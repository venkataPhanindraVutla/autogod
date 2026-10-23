import path from 'node:path'
import type { EscalationTrigger, ToolResult } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import { redact } from '@omnis/shared'
import { baseEnv, definedOnly } from '@omnis/shared/platform'
import type { z } from 'zod'
import { cloudMutateCapability, cloudReadCapability } from './capabilities.js'
import { withIdempotency } from './idempotency.js'
import { logOutcome } from './log.js'
import { assessTier, isHomePath, isProdProfile, type Assessed } from './policy.js'
import { failed, irreversible, observed, preview, publish } from './result.js'
import { CliTimedOut, CliUnavailable, shellRunner, type CliRunner, type ToolCall } from './runner.js'
import { CloudMutateArgsSchema, CloudReadArgsSchema, type CloudMutateArgs, type CloudReadArgs } from './schema.js'
import { forbidsProfileOverride, isReadOnly, type CloudProvider } from './verbs.js'

type CloudArgs = CloudReadArgs | CloudMutateArgs

function bind<T>(
  id: string,
  fallbackTier: number,
  schema: z.ZodType<T>,
  run: (args: T, call: ToolCall) => Promise<ToolResultBody>,
): (input: unknown, call: ToolCall) => Promise<ToolResult> {
  return async (input, call) => {
    const parsed = schema.safeParse(input)
    if (!parsed.success) {
      const refused = publish(failed(call.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema'))
      logOutcome(id, { dry_run: refused.dry_run, ok: false, code: 'E_UNSUPPORTED', tier: fallbackTier })
      return refused
    }
    return withIdempotency(id, parsed.data, call, async () => {
      const result = publish(reportDryRunTier(await run(parsed.data, call)))
      const tier = tierFrom(result, fallbackTier)
      logOutcome(id, { dry_run: result.dry_run, ok: result.ok, code: result.error?.code, tier })
      return result
    })
  }
}

function tierFrom(result: ToolResultBody, fallback: number): number {
  if (result.after && typeof result.after === 'object' && 'tier' in result.after) {
    const tier = result.after.tier
    if (tier === 0 || tier === 1 || tier === 2 || tier === 3) return tier
  }
  return fallback
}

function confirmation(assessed: Assessed): string {
  return assessed.explanation ?? 'tier 3 requires confirmation before the CLI runs'
}

/** ADR-0011: the refusal names the tier and triggers an approval must cover, so the executor asks for exactly that. */
function refusedAt(assessed: Assessed, before: unknown): ToolResultBody {
  const refused = failed(false, 'E_DENIED', confirmation(assessed), before)
  return { ...refused, error: { ...refused.error!, required_tier: assessed.tier, required_triggers: [...assessed.escalations] } }
}

/** ADR-0011: a preview tells the tier probe what the call computes (its `after.tier` and `after.escalations`). */
function reportDryRunTier(result: ToolResultBody): ToolResultBody {
  if (!result.dry_run || !result.ok || !result.after || typeof result.after !== 'object') return result
  const { tier, escalations } = result.after as { tier?: unknown; escalations?: unknown }
  if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) return result
  const triggers = Array.isArray(escalations) ? (escalations.filter((item) => typeof item === 'string') as EscalationTrigger[]) : []
  return { ...result, required_tier: tier, required_triggers: [...new Set(triggers)].sort() }
}

function cloudEnv(configDir: string, profile: string): Record<string, string> {
  return definedOnly({
    ...baseEnv({ HOME: configDir }),
    AWS_PROFILE: profile,
    AWS_SHARED_CREDENTIALS_FILE: path.join(configDir, 'aws-credentials'),
    AWS_CONFIG_FILE: path.join(configDir, 'aws-config'),
    CLOUDSDK_CONFIG: path.join(configDir, 'gcloud'),
    CLOUDSDK_ACTIVE_CONFIG_NAME: profile,
    AZURE_CONFIG_DIR: path.join(configDir, 'azure'),
  })
}

function argvFor(args: CloudArgs): string[] | null {
  if (args.args.some(forbidsProfileOverride)) return null
  const bin = args.bin ?? args.provider
  if (args.provider === 'aws') {
    return [bin, '--profile', args.profile, args.service, ...args.subgroup, args.operation, ...args.args, '--output', 'json']
  }
  if (args.provider === 'gcloud') {
    return [bin, '--configuration', args.profile, args.service, ...args.subgroup, args.operation, ...args.args, '--format=json']
  }
  return [bin, args.service, ...args.subgroup, args.operation, ...args.args, '--output', 'json']
}

function firedFor(provider: CloudProvider, profile: string): EscalationTrigger[] {
  void provider
  return isProdProfile(profile) ? ['prod_cloud_profile'] : []
}

function guardConfig(args: CloudArgs, dryRun: boolean): ToolResultBody | null {
  if (!path.isAbsolute(args.config_dir) || args.config_dir.includes('\0') || args.config_dir.includes('\n')) {
    return failed(dryRun, 'E_UNSUPPORTED', 'config_dir must be an absolute temp directory')
  }
  if (isHomePath(args.config_dir)) {
    return failed(dryRun, 'E_DENIED', 'cloud config_dir must not be the home directory')
  }
  return null
}

function parseBody(stdout: string): unknown | undefined {
  if (stdout.length > 1_000_000) return undefined
  try {
    const value = JSON.parse(stdout) as unknown
    if (value === null || typeof value !== 'object') return undefined
    return redact(value)
  } catch {
    return undefined
  }
}

async function liveCli(
  call: ToolCall,
  args: CloudArgs,
  argv: readonly string[],
  before: unknown,
): Promise<{ ok: true; stdout: string } | { ok: false; result: ToolResultBody }> {
  if (call.signal?.aborted) {
    return { ok: false, result: failed(false, 'E_TIMEOUT', 'the deadline elapsed before the CLI confirmed the change', before) }
  }
  const runner: CliRunner = call.runner ?? shellRunner
  let response
  try {
    response = await runner({
      argv,
      cwd: args.config_dir,
      env: cloudEnv(args.config_dir, args.profile),
      signal: call.signal,
    })
  } catch (error) {
    if (error instanceof CliTimedOut || call.signal?.aborted) {
      return { ok: false, result: failed(false, 'E_TIMEOUT', 'the deadline elapsed before the CLI confirmed the change', before) }
    }
    if (error instanceof CliUnavailable) {
      return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the cloud CLI runner is not configured', before) }
    }
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the cloud CLI runner failed', before) }
  }
  if (response.stdout.length > 1_000_000 || response.stderr.length > 1_000_000) {
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the CLI output was too large', before) }
  }
  if (response.exitCode === 127) {
    return { ok: false, result: failed(false, 'E_UNSUPPORTED', 'the cloud CLI is not available', before) }
  }
  if (response.exitCode !== 0) {
    return { ok: false, result: failed(false, 'E_DENIED', 'the cloud CLI did not confirm the change', before) }
  }
  return { ok: true, stdout: response.stdout }
}

async function runRead(args: CloudReadArgs, call: ToolCall): Promise<ToolResultBody> {
  const blocked = guardConfig(args, call.dryRun)
  if (blocked) return blocked
  if (!isReadOnly(args.provider, args.operation)) {
    return failed(call.dryRun, 'E_UNSUPPORTED', 'the operation is not in the read-only allowlist')
  }
  const argv = argvFor(args)
  if (!argv) return failed(call.dryRun, 'E_UNSUPPORTED', 'a cloud argument would change profile or output')
  const fired = firedFor(args.provider, args.profile)
  const assessed = assessTier(cloudReadCapability.tier, cloudReadCapability.tier_escalation, fired, args.policy)
  const before = { provider: args.provider, profile: args.profile, service: args.service, operation: args.operation }
  const after = {
    tier: assessed.tier,
    escalations: assessed.escalations,
    provider: args.provider,
    profile: args.profile,
    service: args.service,
    operation: args.operation,
    resource: args.resource,
    argv,
  }
  if (call.dryRun) return preview(before, after)
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args, argv, before)
  if (!ran.ok) return ran.result
  const body = parseBody(ran.stdout)
  if (body === undefined) return failed(false, 'E_UNSUPPORTED', 'cloud CLI did not return JSON', before)
  return observed(before, { ...after, body })
}

async function runMutate(args: CloudMutateArgs, call: ToolCall): Promise<ToolResultBody> {
  const blocked = guardConfig(args, call.dryRun)
  if (blocked) return blocked
  const argv = argvFor(args)
  if (!argv) return failed(call.dryRun, 'E_UNSUPPORTED', 'a cloud argument would change profile or output')
  // A read-shaped verb does not lower the tier. Prod does not lower it either.
  const assessed = assessTier(cloudMutateCapability.tier, cloudMutateCapability.tier_escalation, [], args.policy)
  const before = {
    provider: args.provider,
    profile: args.profile,
    service: args.service,
    operation: args.operation,
    resource: args.resource,
  }
  const after = { tier: assessed.tier, escalations: assessed.escalations, ...before, argv }
  if (call.dryRun) return preview(before, after)
  if (!assessed.confirmed) return refusedAt(assessed, before)
  const ran = await liveCli(call, args, argv, before)
  if (!ran.ok) return ran.result
  const body = parseBody(ran.stdout)
  if (body === undefined) return failed(false, 'E_UNSUPPORTED', 'cloud CLI did not return JSON', before)
  return irreversible(before, { tier: assessed.tier, profile: args.profile, resource: args.resource, body }, 'a cloud mutation has no general undo')
}

export const executeCloudRead = bind('dev.cloud.read', cloudReadCapability.tier, CloudReadArgsSchema, runRead)
export const executeCloudMutate = bind('dev.cloud.mutate', cloudMutateCapability.tier, CloudMutateArgsSchema, runMutate)
