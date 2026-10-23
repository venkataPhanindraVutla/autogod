import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import { createId } from '@omnis/shared'
import { beforeAll, afterEach, describe, expect, it } from 'vitest'
import {
  composeDownCapability,
  composePlanCapability,
  composeUpCapability,
  dockerBuildCapability,
  dockerCapabilities,
  dockerExecCapability,
  dockerLogsCapability,
  dockerPruneCapability,
  dockerPruneTool,
  dockerRmCapability,
  dockerRunCapability,
  dockerStopCapability,
  dockerTools,
  executeComposeDown,
  executeComposePlan,
  executeComposeUp,
  executeDockerBuild,
  executeDockerExec,
  executeDockerLogs,
  executeDockerPrune,
  executeDockerRm,
  executeDockerRun,
  executeDockerStop,
  parseCompose,
  tapLogs,
  type CliRequest,
  type CliResponse,
  type CliRunner,
  CliTimedOut,
} from './index.js'
import { PTY_TESTS, useHelperPty } from '../../shell/src/testing/helper-binary.js'

// T-127: the PTY comes from the compiled helper, not /usr/bin/python3.
// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (!PTY_TESTS) return
  await useHelperPty()
}, 240_000)

const dirs: string[] = []
const SECRET = 'supersecretvalue'

const COMPOSE = `services:
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: ${SECRET}
    volumes:
      - db-data:/var/lib/postgresql/data
    env_file:
      - ./app.env
  redis:
    image: redis:7
    environment:
      - REDIS_PASSWORD=${SECRET}
    ports:
      - "6379:6379"
`

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t124-docker-'))
  dirs.push(dir)
  return dir
}

function composeFile(dir: string): string {
  const file = path.join(dir, 'compose.yml')
  writeFileSync(file, COMPOSE)
  writeFileSync(path.join(dir, 'app.env'), `API_TOKEN=${SECRET}\n`)
  return file
}

function recording(reply?: (request: CliRequest) => CliResponse): { calls: CliRequest[]; runner: CliRunner } {
  const calls: CliRequest[] = []
  const runner: CliRunner = async (request) => {
    calls.push(request)
    if (reply) return reply(request)
    return { exitCode: 0, stdout: '{"status":"ok"}', stderr: '' }
  }
  return { calls, runner }
}

function okReply(request: CliRequest): CliResponse {
  if (request.argv[1] === 'build') return { exitCode: 0, stdout: 'sha256:abc123def4567890\n', stderr: '' }
  if (request.argv[1] === 'run') return { exitCode: 0, stdout: `${'b0'.repeat(32)}\n`, stderr: '' }
  if (request.argv[1] === 'logs') return { exitCode: 0, stdout: `started\npassword=${SECRET}\n`, stderr: '' }
  if (request.argv[1] === 'exec') return { exitCode: 0, stdout: 'hello', stderr: '' }
  return { exitCode: 0, stdout: '{"status":"ok"}', stderr: '' }
}

function live(runner: CliRunner, dryRun = false) {
  return { dryRun, idempotencyKey: createId('docker'), runner }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe.skipIf(!PTY_TESTS)('T-124 docker', () => {
  it('capabilities keep the contract', () => {
    expect(dockerTools).toHaveLength(dockerCapabilities.length)
    for (const capability of dockerCapabilities) {
      expect(capability.rungs).toEqual(['T0'])
      expect(capability.dry_run).toBe(true)
      expect(capability.idempotency_key).toBe(capability.id)
      for (const rule of capability.tier_escalation) {
        expect(rule.raise_to).toBeGreaterThan(capability.tier)
      }
      expect(dockerTools.some((tool) => tool.id === capability.id && tool.tier === capability.tier)).toBe(true)
    }
    expect(dockerBuildCapability.tier).toBe(1)
    expect(dockerRmCapability.tier).toBe(2)
    expect(dockerRmCapability.tier_escalation.map((rule) => rule.trigger)).toEqual(['docker_prune'])
    expect(dockerLogsCapability.tier).toBe(0)
    expect(dockerExecCapability.tier).toBe(2)
    expect(composePlanCapability.tier).toBe(0)
    expect(composeUpCapability.tier).toBe(1)
    expect(composeDownCapability.tier_escalation.map((rule) => rule.trigger)).toEqual(['docker_prune', 'path_outside_root'])
    const parsed = dockerRunCapability.args.parse({ image: 'app:1', cwd: '/var/folders/omnis', publish: ['80:8080'] })
    expect(parsed).toMatchObject({ image: 'app:1', interactive: false, publish: ['80:8080'] })
    expect(dockerPruneTool.args.toJSONSchema()).toMatchObject({ type: 'object' })
  })

  it('does not import the harness or cloud, and calls the shell public export', () => {
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/@omnis\/dev-cloud/)
      expect(text, name).not.toMatch(/dev-infra\/cloud/)
      expect(text, name).not.toMatch(/child_process/)
      expect(text, name).not.toMatch(/pty\.openpty/)
    }
    const runner = readFileSync(path.join(import.meta.dirname, 'runner.ts'), 'utf8')
    expect(runner).toContain("from '../../shell/src/index.js'")
    expect(runner).toContain('executeShell')
  })

  it('Volume prune is tier 3', async () => {
    expect(dockerPruneCapability.tier).toBe(3)
    const dir = scratch()
    const fake = recording()
    const volume = await executeDockerPrune({ target: 'volume', cwd: dir, resources: ['db-data'] }, live(fake.runner))
    expect(volume.ok).toBe(false)
    expect(volume.error?.code).toBe('E_DENIED')
    expect(volume.error?.explanation).toBe('tier 3 requires confirmation before the CLI runs')
    const system = await executeDockerPrune({ target: 'system', cwd: dir }, live(fake.runner))
    expect(system.ok).toBe(false)
    expect(system.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(0)
    const preview = await executeDockerPrune(
      { target: 'volume', cwd: dir, resources: ['db-data'] },
      live(fake.runner, true),
    )
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.after).toMatchObject({
      tier: 3,
      target: 'volume',
      resources: ['db-data'],
      argv: ['docker', 'volume', 'prune', '--force'],
    })
    expect(fake.calls).toHaveLength(0)
    const confirmed = await executeDockerPrune(
      { target: 'system', cwd: dir, policy: { allowed_tier: 3, triggers: [] } },
      live(fake.runner),
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.undo_handle).toBeNull()
    expect(confirmed.undo_unavailable_reason).toBe('pruned resources cannot be restored')
    expect(fake.calls.map((call) => call.argv)).toEqual([['docker', 'system', 'prune', '--force']])
    expect(fake.calls[0]?.env.HOME).toBe(dir)
    expect(fake.calls[0]?.env.DOCKER_HOST).toBeUndefined()
  })

  it('any mutating call needs a tier-3 preview', async () => {
    const dir = scratch()
    const file = composeFile(dir)
    const fake = recording()
    const previews: ToolResult[] = []
    const calls = [
      () => executeDockerBuild({ context: dir, cwd: dir, roots: [dir], tag: 'app:1' }, live(fake.runner, true)),
      () => executeDockerRun({ image: 'app:1', cwd: dir }, live(fake.runner, true)),
      () => executeDockerStop({ container: 'web', cwd: dir }, live(fake.runner, true)),
      () => executeDockerRm({ container: 'web', cwd: dir }, live(fake.runner, true)),
      () => executeDockerExec({ container: 'web', command: ['echo', 'hi'], cwd: dir }, live(fake.runner, true)),
      () => executeDockerPrune({ target: 'volume', cwd: dir }, live(fake.runner, true)),
      () => executeComposeUp({ file, cwd: dir, roots: [dir] }, live(fake.runner, true)),
      () => executeComposeDown({ file, cwd: dir, roots: [dir] }, live(fake.runner, true)),
      () =>
        executeComposeDown(
          { file, cwd: dir, roots: [dir], volumes: true, prune: true },
          live(fake.runner, true),
        ),
      () =>
        executeDockerRm({ container: 'web', cwd: dir, volumes: true, prune: true }, live(fake.runner, true)),
    ]
    for (const call of calls) {
      const result = await call()
      expect(result.ok).toBe(true)
      expect(result.dry_run).toBe(true)
      expect(result.undo_handle).toBeNull()
      expect(result.undo_unavailable_reason).toBe('dry run applies nothing')
      expect(result.after).toEqual(expect.objectContaining({ tier: expect.any(Number) }))
      previews.push(result)
    }
    expect(fake.calls).toHaveLength(0)
    expect(previews[5]?.after).toMatchObject({ tier: 3, target: 'volume' })
    expect(previews[8]?.after).toMatchObject({ tier: 3, escalations: ['docker_prune'] })
    expect(previews[9]?.after).toMatchObject({ tier: 3, escalations: ['docker_prune'] })
    expect(previews[0]?.after).toMatchObject({ tier: 1 })
    expect(JSON.stringify(previews)).not.toContain(SECRET)
  })

  it('dev.docker.build fails when the CLI is not available', async () => {
    const dir = scratch()
    const result = await executeDockerBuild(
      { context: dir, cwd: dir, roots: [dir], bin: path.join(dir, 'missing-docker') },
      { dryRun: false, idempotencyKey: createId('docker') },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('the docker CLI is not available')
  })

  it('dev.docker.run rejects an interactive tty', async () => {
    const dir = scratch()
    const fake = recording()
    const result = await executeDockerRun({ image: 'app:1', cwd: dir, interactive: true }, live(fake.runner))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).toHaveLength(0)
  })

  it('dev.docker.stop fails when the CLI does not confirm', async () => {
    const dir = scratch()
    const fake = recording(asyncLike(1))
    const result = await executeDockerStop({ container: 'web', cwd: dir }, live(fake.runner))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(JSON.stringify(result)).not.toContain('stderr-secret')
    const timed = recording(() => {
      throw new CliTimedOut()
    })
    const timeout = await executeDockerStop({ container: 'web', cwd: dir }, live(timed.runner))
    expect(timeout.error?.code).toBe('E_TIMEOUT')
  })

  it('dev.docker.rm fails when the CLI does not confirm', async () => {
    const dir = scratch()
    const fake = recording(asyncLike(1))
    const result = await executeDockerRm({ container: 'web', cwd: dir }, live(fake.runner))
    expect(result.error?.code).toBe('E_DENIED')
    const volumes = recording()
    const refused = await executeDockerRm(
      { container: 'web', cwd: dir, volumes: true, prune: true, policy: { allowed_tier: 2, triggers: ['docker_prune'] } },
      live(volumes.runner),
    )
    expect(refused.error?.code).toBe('E_DENIED')
    expect(volumes.calls).toHaveLength(0)
  })

  it('dev.docker.logs rejects follow', async () => {
    const dir = scratch()
    const fake = recording()
    const follow = await executeDockerLogs({ container: 'web', cwd: dir, follow: true }, live(fake.runner))
    expect(follow.error?.code).toBe('E_UNSUPPORTED')
    const engine = await executeDockerLogs({ container: 'web', cwd: dir, stream: 'engine' }, live(fake.runner))
    expect(engine.error?.code).toBe('E_UNSUPPORTED')
    expect(engine.error?.explanation).toBe('engine API socket streaming is not available in this build')
    expect(fake.calls).toHaveLength(0)
  })

  it('dev.docker.exec rejects an interactive session', async () => {
    const dir = scratch()
    const fake = recording()
    const result = await executeDockerExec(
      { container: 'web', command: ['sh'], cwd: dir, interactive: true },
      live(fake.runner),
    )
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).toHaveLength(0)
  })

  it('dev.compose.plan rejects unsupported compose syntax', async () => {
    const dir = scratch()
    const file = path.join(dir, 'compose.yml')
    writeFileSync(file, 'services:\n\tdb:\n\t\timage: nope\n')
    const result = await executeComposePlan({ file, roots: [dir] }, live(recording().runner, true))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('compose file uses syntax this parser does not support')
    expect(parseCompose('services: [db]\n').ok).toBe(false)
  })

  it('dev.compose.up fails when the CLI is not available', async () => {
    const dir = scratch()
    const file = composeFile(dir)
    const result = await executeComposeUp(
      { file, cwd: dir, roots: [dir], bin: path.join(dir, 'missing-docker') },
      { dryRun: false, idempotencyKey: createId('docker') },
    )
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('the docker CLI is not available')
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  it('dev.compose.down does not remove volumes without confirmation', async () => {
    const dir = scratch()
    const file = composeFile(dir)
    const fake = recording()
    const result = await executeComposeDown(
      { file, cwd: dir, roots: [dir], volumes: true, prune: true },
      live(fake.runner),
    )
    expect(result.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(0)
    const named = await executeComposeDown(
      { file, cwd: dir, roots: [dir], volumes: true, prune: true, policy: { allowed_tier: 3, triggers: [] } },
      live(fake.runner),
    )
    expect(named.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(0)
  })

  it('no argument lowers a tier', async () => {
    const dir = scratch()
    const fake = recording()
    const preview = await executeDockerPrune(
      { target: 'volume', cwd: dir, policy: { allowed_tier: 0, triggers: [] } },
      live(fake.runner, true),
    )
    expect(preview.after).toMatchObject({ tier: 3 })
    const livePrune = await executeDockerPrune(
      { target: 'volume', cwd: dir, policy: { allowed_tier: 0, triggers: [] } },
      live(fake.runner),
    )
    expect(livePrune.error?.code).toBe('E_DENIED')
    const outside = await executeDockerBuild(
      { context: '/omnis-t124-outside', cwd: dir, roots: [dir] },
      live(fake.runner),
    )
    expect(outside.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(0)
    expect(dockerRunCapability.args.safeParse({ image: 'app:1', cwd: dir, tier: 0 }).success).toBe(false)
  })

  it('build and run read the id the real CLI prints, with time for a build or a pull (T-406 gap)', async () => {
    const dir = scratch()
    const fake = recording(okReply)
    const built = await executeDockerBuild({ context: dir, cwd: dir, roots: [dir], tag: 'app:1' }, live(fake.runner))
    expect(built.after).toMatchObject({ image_id: 'sha256:abc123def4567890' })
    expect(fake.calls[0]?.argv.slice(1, 3)).toEqual(['build', '--quiet'])
    expect(fake.calls[0]?.timeoutMs).toBeGreaterThanOrEqual(300_000)
    const ran = await executeDockerRun({ image: 'app:1', cwd: dir, publish: [] }, live(fake.runner))
    expect(ran.after).toMatchObject({ container_id: 'b0'.repeat(32) })
    expect(fake.calls[1]?.timeoutMs).toBeGreaterThanOrEqual(300_000)
    // Progress text or JSON is not a confirmation.
    for (const stdout of ['Successfully built 1234\n', '{"container_id":"box1"}']) {
      const odd = await executeDockerRun({ image: 'app:1', cwd: dir, publish: [] }, live(async () => ({ exitCode: 0, stdout, stderr: '' })))
      expect(odd.error, stdout).toMatchObject({ code: 'E_UNSUPPORTED', explanation: 'the docker CLI did not confirm the change' })
    }
  })

  it('a repeated idempotency key does not run twice', async () => {
    const dir = scratch()
    const fake = recording(okReply)
    const key = createId('docker')
    const args = { context: dir, cwd: dir, roots: [dir], tag: 'app:1' }
    const first = await executeDockerBuild(args, { dryRun: false, idempotencyKey: key, runner: fake.runner })
    const second = await executeDockerBuild(args, { dryRun: false, idempotencyKey: key, runner: fake.runner })
    expect(first.ok).toBe(true)
    expect(second).toEqual(first)
    expect(first.undo_handle).toBe('rmi:sha256:abc123def4567890')
    expect(fake.calls).toHaveLength(1)
    const clash = await executeDockerBuild(
      { ...args, tag: 'other:1' },
      { dryRun: false, idempotencyKey: key, runner: fake.runner },
    )
    expect(clash.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(1)
  })

  it('live mutations return undo or a written reason', async () => {
    const dir = scratch()
    const file = composeFile(dir)
    const previous = process.env.AWS_SECRET_ACCESS_KEY
    process.env.AWS_SECRET_ACCESS_KEY = 'AKIAzzzzzzzzzzzzzzzz'
    process.env.DOCKER_HOST = 'unix:///omnis-not-a-socket'
    const fake = recording(okReply)
    try {
      const run = await executeDockerRun({ image: 'app:1', name: 'web', cwd: dir, publish: ['8080:80'] }, live(fake.runner))
      expect(run.undo_handle).toBe(`stop:${'b0'.repeat(32)}`)
      const stop = await executeDockerStop({ container: 'web', cwd: dir }, live(fake.runner))
      expect(stop.undo_handle).toBe('start:web')
      const rm = await executeDockerRm({ container: 'web', cwd: dir }, live(fake.runner))
      expect(rm.undo_unavailable_reason).toBe('removing a container cannot be undone')
      const execd = await executeDockerExec({ container: 'web', command: ['echo', 'hi'], cwd: dir }, live(fake.runner))
      expect(execd.undo_unavailable_reason).toBe('a command inside a container has no general undo')
      expect(execd.after).toMatchObject({ text: 'hello' })
      const logs = await executeDockerLogs({ container: 'web', cwd: dir }, live(fake.runner))
      expect(JSON.stringify(logs)).not.toContain(SECRET)
      expect(JSON.stringify(logs.after)).toContain('[redacted]')
      const up = await executeComposeUp({ file, cwd: dir, roots: [dir], services: ['db'] }, live(fake.runner))
      expect(up.ok).toBe(true)
      expect(up.undo_handle).toMatch(/^compose:down:/)
      const down = await executeComposeDown({ file, cwd: dir, roots: [dir] }, live(fake.runner))
      expect(down.undo_handle).toMatch(/^compose:up:/)
      for (const call of fake.calls) {
        expect(call.env.HOME).toBe(dir)
        expect(call.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
        expect(call.env.DOCKER_HOST).toBeUndefined()
      }
      expect(fake.calls.some((call) => call.argv.includes('--volumes'))).toBe(false)
    } finally {
      if (previous === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = previous
      delete process.env.DOCKER_HOST
    }
  })

  it('the default runner is the shell executor and does not see the daemon env', async () => {
    const dir = scratch()
    const stub = path.join(dir, 'docker')
    writeFileSync(
      stub,
      '#!/bin/sh\nprintf \'%s\\n\' "$@" >> "$HOME/argv.log"\nprintf \'%s\\n\' "DOCKER_HOST=${DOCKER_HOST-unset}" >> "$HOME/argv.log"\nexit 0\n',
      { mode: 0o755 },
    )
    const previous = process.env.DOCKER_HOST
    process.env.DOCKER_HOST = 'unix:///omnis-not-a-socket'
    try {
      const volume = await executeDockerPrune(
        { target: 'volume', cwd: dir, bin: stub, policy: { allowed_tier: 3, triggers: [] } },
        { dryRun: false, idempotencyKey: createId('docker') },
      )
      expect(volume.ok).toBe(true)
      const system = await executeDockerPrune(
        { target: 'system', cwd: dir, bin: stub, policy: { allowed_tier: 3, triggers: [] } },
        { dryRun: false, idempotencyKey: createId('docker') },
      )
      expect(system.ok).toBe(true)
      const log = readFileSync(path.join(dir, 'argv.log'), 'utf8')
      expect(log).toContain('volume')
      expect(log).toContain('prune')
      expect(log).toContain('system')
      expect(log).toContain('DOCKER_HOST=unset')
      expect(log).not.toContain('omnis-not-a-socket')
    } finally {
      if (previous === undefined) delete process.env.DOCKER_HOST
      else process.env.DOCKER_HOST = previous
    }
  })

  it('logs and results omit secrets', async () => {
    const dir = scratch()
    const file = composeFile(dir)
    const lines: string[] = []
    const stop = tapLogs((line) => lines.push(line))
    try {
      const plan = await executeComposePlan({ file, roots: [dir] }, live(recording().runner))
      expect(plan.ok).toBe(true)
      expect(plan.after).toMatchObject({
        env_names: ['POSTGRES_PASSWORD', 'REDIS_PASSWORD', 'API_TOKEN'],
        volumes: ['db-data:/var/lib/postgresql/data'],
      })
      const packed = JSON.stringify(plan) + lines.join('\n')
      expect(packed).not.toContain(SECRET)
      expect(ToolResultSchema.parse(plan).ok).toBe(true)
    } finally {
      stop()
    }
  })
})

function asyncLike(exitCode: number): (request: CliRequest) => CliResponse {
  return () => ({ exitCode, stdout: '', stderr: 'stderr-secret' })
}
