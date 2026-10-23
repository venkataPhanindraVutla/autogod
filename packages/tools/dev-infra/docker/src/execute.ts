import { realpathSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import type { EscalationTrigger, Tier, ToolResult } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import type { z } from 'zod'
import {
  composeDownCapability,
  composePlanCapability,
  composeUpCapability,
  dockerBuildCapability,
  dockerExecCapability,
  dockerLogsCapability,
  dockerPruneCapability,
  dockerRmCapability,
  dockerRunCapability,
  dockerStopCapability,
} from './capabilities.js'
import { parseCompose, type ComposeModel } from './compose.js'
import { withIdempotency } from './idempotency.js'
import { logOutcome } from './log.js'
import { outsideRoots, pathEscalations, projectName, rejectPath } from './paths.js'
import { assessTier, type Assessed, type PolicyDecision } from './policy.js'
import { applied, failed, irreversible, observed, preview, publicText, publish } from './result.js'
import { CliTimedOut, CliUnavailable, scrubbedEnv, shellRunner, type CliRunner, type ToolCall } from './runner.js'
import type {
  ComposeDownArgs,
  ComposePlanArgs,
  ComposeUpArgs,
  DockerBuildArgs,
  DockerExecArgs,
  DockerLogsArgs,
  DockerPruneArgs,
  DockerRmArgs,
  DockerRunArgs,
  DockerStopArgs,
} from './schema.js'
import {
  ComposeDownArgsSchema,
  ComposePlanArgsSchema,
  ComposeUpArgsSchema,
  DockerBuildArgsSchema,
  DockerExecArgsSchema,
  DockerLogsArgsSchema,
  DockerPruneArgsSchema,
  DockerRmArgsSchema,
  DockerRunArgsSchema,
  DockerStopArgsSchema,
} from './schema.js'

/** A build compiles; a run may pull its image first. Every other command answers within the runner's 8 s. */
const BUILD_TIMEOUT_MS = 600_000
const RUN_TIMEOUT_MS = 300_000

interface Project {
  services: readonly string[]
  volumes: readonly string[]
  env_names: readonly string[]
  env_files: readonly string[]
  escalations: EscalationTrigger[]
}

function bind<T>(
  id: string,
  tierOf: (result: ToolResultBody) => number,
  schema: z.ZodType<T>,
  run: (args: T, call: ToolCall) => Promise<ToolResultBody>,
): (input: unknown, call: ToolCall) => Promise<ToolResult> {
  return async (input, call) => {
    const parsed = schema.safeParse(input)
    if (!parsed.success) {
      const refused = publish(failed(call.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema'))
      logOutcome(id, { dry_run: refused.dry_run, ok: false, code: 'E_UNSUPPORTED', tier: tierOf(refused) })
      return refused
    }
    return withIdempotency(id, parsed.data, call, async () => {
      const result = publish(reportDryRunTier(await run(parsed.data, call)))
      logOutcome(id, {
        dry_run: result.dry_run,
        ok: result.ok,
        code: result.error?.code,
        tier: tierOf(result),
      })
      return result
    })
  }
}

/** ADR-0011: a preview tells the tier probe what the call computes (its `after.tier` and `after.escalations`). */
function reportDryRunTier(result: ToolResultBody): ToolResultBody {
  if (!result.dry_run || !result.ok || !result.after || typeof result.after !== 'object') return result
  const { tier, escalations } = result.after as { tier?: unknown; escalations?: unknown }
  if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) return result
  const triggers = Array.isArray(escalations) ? (escalations.filter((item) => typeof item === 'string') as EscalationTrigger[]) : []
  return { ...result, required_tier: tier, required_triggers: [...new Set(triggers)].sort() }
}

function tierFrom(result: ToolResultBody, fallback: number): number {
  if (result.after && typeof result.after === 'object' && 'tier' in result.after) {
    const tier = result.after.tier
    if (tier === 0 || tier === 1 || tier === 2 || tier === 3) return tier
  }
  return fallback
}

function directory(cwd: string): boolean {
  try {
    return statSync(cwd).isDirectory()
  } catch {
    return false
  }
}

async function liveCli(
  call: ToolCall,
  cwd: string,
  argv: readonly string[],
  before: unknown,
  timeoutMs?: number,
): Promise<{ ok: true; stdout: string } | { ok: false; result: ToolResultBody }> {
  if (call.signal?.aborted) {
    return { ok: false, result: failed(false, 'E_TIMEOUT', 'the deadline elapsed before the CLI confirmed the change', before) }
  }
  if (!directory(cwd)) {
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'cwd is not a directory', before) }
  }
  const runner: CliRunner = call.runner ?? shellRunner
  let response
  try {
    response = await runner({ argv, cwd, env: scrubbedEnv(cwd), signal: call.signal, ...(timeoutMs ? { timeoutMs } : {}) })
  } catch (error) {
    if (error instanceof CliTimedOut || call.signal?.aborted) {
      return { ok: false, result: failed(false, 'E_TIMEOUT', 'the deadline elapsed before the CLI confirmed the change', before) }
    }
    if (error instanceof CliUnavailable) {
      return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the docker CLI runner is not configured', before) }
    }
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the docker CLI runner failed', before) }
  }
  if (response.stdout.length > 1_000_000 || response.stderr.length > 1_000_000) {
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the CLI output was too large', before) }
  }
  if (response.exitCode === 127) {
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the docker CLI is not available', before) }
  }
  if (response.exitCode !== 0) {
    return { ok: false, result: failed(false, 'E_DENIED', 'the docker CLI did not confirm the change', before) }
  }
  return { ok: true, stdout: response.stdout }
}

function confirmation(assessed: Assessed): string {
  return assessed.explanation ?? 'tier 3 requires confirmation before the CLI runs'
}

/** ADR-0011: the refusal names the tier and triggers an approval must cover, so the executor asks for exactly that. */
function refusedAt(assessed: Assessed, before: unknown): ToolResultBody {
  const refused = failed(false, 'E_DENIED', confirmation(assessed), before)
  return { ...refused, error: { ...refused.error!, required_tier: assessed.tier, required_triggers: [...assessed.escalations] } }
}

/**
 * The id the CLI prints as its last stdout line: `docker build --quiet` prints `sha256:<hex>`, `docker run
 * --detach` the container's hex id. Anything else is not a confirmation.
 */
function printedId(stdout: string, kind: 'image' | 'container'): string | null {
  const last = stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? ''
  const pattern = kind === 'image' ? /^sha256:[a-f0-9]{12,64}$/ : /^[a-f0-9]{12,64}$/
  return pattern.test(last) ? last : null
}

function envNames(text: string): string[] | null {
  if (text.length > 1_048_576 || text.includes('\0')) return null
  const names: string[] = []
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const body = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eq = body.indexOf('=')
    const name = eq === -1 ? body : body.slice(0, eq)
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null
    names.push(name)
  }
  return names
}

/**
 * A compose file outside the granted roots is not opened. Env values are
 * never copied out; only names are. An env file outside the roots is named
 * in the plan and left unread.
 */
function loadCompose(file: string, roots: readonly string[]): { ok: true; project: Project } | { ok: false; explanation: string } {
  if ([file, ...roots].some(rejectPath)) return { ok: false, explanation: 'paths must be absolute' }
  const escalations = pathEscalations([file], roots)
  if (escalations.length > 0) {
    return {
      ok: true,
      project: { services: [], volumes: [], env_names: [], env_files: [], escalations },
    }
  }
  let real: string
  try {
    real = realpathSync(file)
  } catch {
    return { ok: false, explanation: 'compose file could not be read' }
  }
  if (outsideRoots(real, roots)) {
    return {
      ok: true,
      project: { services: [], volumes: [], env_names: [], env_files: [], escalations: ['path_outside_root'] },
    }
  }
  let text: string
  try {
    const info = statSync(real)
    if (!info.isFile() || info.size > 1_048_576) return { ok: false, explanation: 'compose file could not be read' }
    text = readFileSync(real, 'utf8')
  } catch {
    return { ok: false, explanation: 'compose file could not be read' }
  }
  const parsed = parseCompose(text)
  if (!parsed.ok) return { ok: false, explanation: 'compose file uses syntax this parser does not support' }
  const model: ComposeModel = parsed.model
  const names = [...model.env_names]
  const fired = [...escalations]
  for (const envFile of model.env_files) {
    const resolved = path.resolve(path.dirname(real), envFile)
    if (rejectPath(resolved) || outsideRoots(resolved, roots)) {
      if (!fired.includes('path_outside_root')) fired.push('path_outside_root')
      continue
    }
    let envReal: string
    try {
      envReal = realpathSync(resolved)
    } catch {
      return { ok: false, explanation: 'an env file named in the compose file could not be read' }
    }
    if (outsideRoots(envReal, roots)) {
      if (!fired.includes('path_outside_root')) fired.push('path_outside_root')
      continue
    }
    let envText: string
    try {
      const info = statSync(envReal)
      if (!info.isFile() || info.size > 1_048_576) {
        return { ok: false, explanation: 'an env file named in the compose file could not be read' }
      }
      envText = readFileSync(envReal, 'utf8')
    } catch {
      return { ok: false, explanation: 'an env file named in the compose file could not be read' }
    }
    const extracted = envNames(envText)
    if (!extracted) return { ok: false, explanation: 'an env file uses syntax this parser does not support' }
    names.push(...extracted)
  }
  return {
    ok: true,
    project: {
      services: model.services,
      volumes: model.volumes,
      env_names: names,
      env_files: model.env_files,
      escalations: fired,
    },
  }
}

function planView(project: Project, extra: EscalationTrigger[]): EscalationTrigger[] {
  const fired = [...project.escalations]
  for (const trigger of extra) {
    if (!fired.includes(trigger)) fired.push(trigger)
  }
  return fired
}

async function runBuild(args: DockerBuildArgs, call: ToolCall): Promise<ToolResultBody> {
  const dockerfile = args.dockerfile ?? path.join(args.context, 'Dockerfile')
  if ([args.context, dockerfile, args.cwd, ...args.roots].some(rejectPath)) {
    return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  }
  const fired = pathEscalations([args.context, dockerfile, args.cwd], args.roots)
  const assessed = assessTier(dockerBuildCapability.tier, dockerBuildCapability.tier_escalation, fired, args.policy)
  // --quiet: stdout is only the image id, which is the confirmation and the undo handle.
  const argv = [args.bin, 'build', '--quiet', '--file', dockerfile, ...(args.tag ? ['--tag', args.tag] : []), args.context]
  const before = { context: args.context, tag: args.tag ?? null }
  const after = { tier: assessed.tier, escalations: assessed.escalations, argv }
  if (call.dryRun) return preview(before, after)
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before, BUILD_TIMEOUT_MS)
  if (!ran.ok) return ran.result
  const imageId = printedId(ran.stdout, 'image')
  if (!imageId) return failed(false, 'E_UNSUPPORTED', 'the docker CLI did not confirm the change', before)
  return applied(before, { image_id: imageId, tier: assessed.tier }, `rmi:${imageId}`)
}

async function runRun(args: DockerRunArgs, call: ToolCall): Promise<ToolResultBody> {
  if (args.interactive) return failed(call.dryRun, 'E_UNSUPPORTED', 'interactive docker run needs a TTY this capability does not attach')
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const assessed = assessTier(dockerRunCapability.tier, dockerRunCapability.tier_escalation, [], args.policy)
  const argv = [
    args.bin,
    'run',
    '--detach',
    ...(args.name ? ['--name', args.name] : []),
    ...args.publish.flatMap((port) => ['--publish', port]),
    args.image,
  ]
  const before = { image: args.image, name: args.name ?? null }
  if (call.dryRun) return preview(before, { tier: assessed.tier, escalations: assessed.escalations, argv })
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before, RUN_TIMEOUT_MS)
  if (!ran.ok) return ran.result
  const containerId = printedId(ran.stdout, 'container')
  if (!containerId) return failed(false, 'E_UNSUPPORTED', 'the docker CLI did not confirm the change', before)
  return applied(before, { container_id: containerId, tier: assessed.tier }, `stop:${containerId}`)
}

async function runStop(args: DockerStopArgs, call: ToolCall): Promise<ToolResultBody> {
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const assessed = assessTier(dockerStopCapability.tier, dockerStopCapability.tier_escalation, [], args.policy)
  const argv = [args.bin, 'stop', args.container]
  const before = { container: args.container }
  if (call.dryRun) return preview(before, { tier: assessed.tier, escalations: assessed.escalations, argv })
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  return applied(before, { container: args.container, tier: assessed.tier }, `start:${args.container}`)
}

async function runRm(args: DockerRmArgs, call: ToolCall): Promise<ToolResultBody> {
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const fired: EscalationTrigger[] = args.volumes || args.prune ? ['docker_prune'] : []
  const assessed = assessTier(dockerRmCapability.tier, dockerRmCapability.tier_escalation, fired, args.policy)
  const argv = [args.bin, 'rm', ...(args.volumes ? ['--volumes'] : []), args.container]
  const before = { container: args.container, volumes: args.volumes }
  if (call.dryRun) return preview(before, { tier: assessed.tier, escalations: assessed.escalations, argv })
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  return irreversible(before, { container: args.container, tier: assessed.tier }, 'removing a container cannot be undone')
}

async function runLogs(args: DockerLogsArgs, call: ToolCall): Promise<ToolResultBody> {
  if (args.follow) return failed(call.dryRun, 'E_UNSUPPORTED', 'following logs is not supported; request a bounded tail')
  if (args.stream === 'engine') {
    return failed(call.dryRun, 'E_UNSUPPORTED', 'engine API socket streaming is not available in this build')
  }
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const assessed = assessTier(dockerLogsCapability.tier, dockerLogsCapability.tier_escalation, [], args.policy)
  const argv = [args.bin, 'logs', '--tail', String(args.tail), args.container]
  const before = { container: args.container }
  if (call.dryRun) return preview(before, { tier: assessed.tier, escalations: assessed.escalations, argv })
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  const text = publicText(ran.stdout)
  if (text === null) return failed(false, 'E_UNSUPPORTED', 'the CLI output was too large', before)
  return observed(before, { container: args.container, tier: assessed.tier, text })
}

async function runExec(args: DockerExecArgs, call: ToolCall): Promise<ToolResultBody> {
  if (args.interactive) {
    return failed(call.dryRun, 'E_UNSUPPORTED', 'interactive docker exec needs a TTY this capability does not attach')
  }
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const assessed = assessTier(dockerExecCapability.tier, dockerExecCapability.tier_escalation, [], args.policy)
  const argv = [args.bin, 'exec', args.container, ...args.command]
  const before = { container: args.container, command: args.command }
  if (call.dryRun) return preview(before, { tier: assessed.tier, escalations: assessed.escalations, argv })
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  const text = publicText(ran.stdout)
  if (text === null) return failed(false, 'E_UNSUPPORTED', 'the CLI output was too large', before)
  return irreversible(before, { container: args.container, tier: assessed.tier, text }, 'a command inside a container has no general undo')
}

async function runPrune(args: DockerPruneArgs, call: ToolCall): Promise<ToolResultBody> {
  if (rejectPath(args.cwd)) return failed(call.dryRun, 'E_UNSUPPORTED', 'paths must be absolute')
  const assessed = assessTier(dockerPruneCapability.tier, dockerPruneCapability.tier_escalation, [], args.policy)
  const argv =
    args.target === 'volume'
      ? [args.bin, 'volume', 'prune', '--force']
      : [args.bin, 'system', 'prune', '--force']
  const before = { target: args.target, resources: args.resources }
  const after = { tier: assessed.tier, escalations: assessed.escalations, target: args.target, resources: args.resources, argv }
  if (call.dryRun) return preview(before, after)
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  return irreversible(before, { target: args.target, tier: assessed.tier }, 'pruned resources cannot be restored')
}

function composeArgs(file: string, cwd: string, roots: readonly string[], policy: PolicyDecision | undefined, rules: readonly { trigger: EscalationTrigger; raise_to: Tier }[], base: Tier) {
  const loaded = loadCompose(file, roots)
  if (!loaded.ok) return { ok: false as const, explanation: loaded.explanation }
  if (rejectPath(cwd)) return { ok: false as const, explanation: 'paths must be absolute' }
  const fired = planView(loaded.project, pathEscalations([cwd], roots))
  const assessed = assessTier(base, rules, fired, policy)
  return { ok: true as const, project: loaded.project, assessed }
}

async function runPlan(args: ComposePlanArgs, call: ToolCall): Promise<ToolResultBody> {
  const loaded = composeArgs(args.file, path.dirname(args.file), args.roots, args.policy, composePlanCapability.tier_escalation, composePlanCapability.tier)
  if (!loaded.ok) return failed(call.dryRun, 'E_UNSUPPORTED', loaded.explanation)
  const before = { file: args.file }
  const after = {
    tier: loaded.assessed.tier,
    escalations: loaded.assessed.escalations,
    services: loaded.project.services,
    volumes: loaded.project.volumes,
    env_names: loaded.project.env_names,
    env_files: loaded.project.env_files,
  }
  if (call.dryRun || loaded.assessed.tier === 0) return call.dryRun ? preview(before, after) : observed(before, after)
  if (!loaded.assessed.confirmed) return refusedAt(loaded.assessed, before)
  return observed(before, after)
}

async function runUp(args: ComposeUpArgs, call: ToolCall): Promise<ToolResultBody> {
  const loaded = composeArgs(args.file, args.cwd, args.roots, args.policy, composeUpCapability.tier_escalation, composeUpCapability.tier)
  if (!loaded.ok) return failed(call.dryRun, 'E_UNSUPPORTED', loaded.explanation)
  if (
    loaded.project.services.length > 0 &&
    args.services.some((service) => !loaded.project.services.includes(service))
  ) {
    return failed(call.dryRun, 'E_UNSUPPORTED', 'a requested service is not in the compose file')
  }
  const name = projectName(args.file)
  const argv = [args.bin, 'compose', '--file', args.file, '--project-name', name, 'up', '--detach', ...args.services]
  const before = {
    file: args.file,
    services: loaded.project.services,
    volumes: loaded.project.volumes,
    env_names: loaded.project.env_names,
  }
  const after = { tier: loaded.assessed.tier, escalations: loaded.assessed.escalations, argv, ...before }
  if (call.dryRun) return preview(before, after)
  if (!loaded.assessed.confirmed) return refusedAt(loaded.assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  return applied(before, { project: name, tier: loaded.assessed.tier }, `compose:down:${name}`)
}

async function runDown(args: ComposeDownArgs, call: ToolCall): Promise<ToolResultBody> {
  const loaded = composeArgs(args.file, args.cwd, args.roots, args.policy, composeDownCapability.tier_escalation, composeDownCapability.tier)
  if (!loaded.ok) return failed(call.dryRun, 'E_UNSUPPORTED', loaded.explanation)
  const fired: EscalationTrigger[] = [...loaded.assessed.escalations]
  if ((args.volumes || args.prune) && !fired.includes('docker_prune')) fired.push('docker_prune')
  const assessed = assessTier(composeDownCapability.tier, composeDownCapability.tier_escalation, fired, args.policy)
  const name = projectName(args.file)
  const argv = [args.bin, 'compose', '--file', args.file, '--project-name', name, 'down', ...(args.volumes ? ['--volumes'] : [])]
  const before = { file: args.file, volumes: args.volumes, services: loaded.project.services }
  const after = { tier: assessed.tier, escalations: assessed.escalations, argv, services: loaded.project.services, volumes: loaded.project.volumes }
  if (call.dryRun) return preview(before, after)
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args.cwd, argv, before)
  if (!ran.ok) return ran.result
  if (args.volumes) return irreversible(before, { project: name, tier: assessed.tier }, 'removed volumes cannot be restored')
  return applied(before, { project: name, tier: assessed.tier }, `compose:up:${name}`)
}

export const executeDockerBuild = bind('dev.docker.build', (result) => tierFrom(result, dockerBuildCapability.tier), DockerBuildArgsSchema, runBuild)
export const executeDockerRun = bind('dev.docker.run', (result) => tierFrom(result, dockerRunCapability.tier), DockerRunArgsSchema, runRun)
export const executeDockerStop = bind('dev.docker.stop', (result) => tierFrom(result, dockerStopCapability.tier), DockerStopArgsSchema, runStop)
export const executeDockerRm = bind('dev.docker.rm', (result) => tierFrom(result, dockerRmCapability.tier), DockerRmArgsSchema, runRm)
export const executeDockerLogs = bind('dev.docker.logs', (result) => tierFrom(result, dockerLogsCapability.tier), DockerLogsArgsSchema, runLogs)
export const executeDockerExec = bind('dev.docker.exec', (result) => tierFrom(result, dockerExecCapability.tier), DockerExecArgsSchema, runExec)
export const executeDockerPrune = bind('dev.docker.prune', (result) => tierFrom(result, dockerPruneCapability.tier), DockerPruneArgsSchema, runPrune)
export const executeComposePlan = bind('dev.compose.plan', (result) => tierFrom(result, composePlanCapability.tier), ComposePlanArgsSchema, runPlan)
export const executeComposeUp = bind('dev.compose.up', (result) => tierFrom(result, composeUpCapability.tier), ComposeUpArgsSchema, runUp)
export const executeComposeDown = bind('dev.compose.down', (result) => tierFrom(result, composeDownCapability.tier), ComposeDownArgsSchema, runDown)
