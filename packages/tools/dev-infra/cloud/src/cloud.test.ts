import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { beforeAll, afterEach, describe, expect, it } from 'vitest'
import {
  cloudCapabilities,
  cloudMutateCapability,
  cloudReadCapability,
  cloudTools,
  executeCloudMutate,
  executeCloudRead,
  tapLogs,
  type CliRequest,
  type CliResponse,
  type CliRunner,
} from './index.js'
import { useHelperPty } from '../../shell/src/testing/helper-binary.js'

// T-127: the PTY comes from the compiled helper, not /usr/bin/python3.
// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  await useHelperPty()
}, 240_000)

const KEY = 'AKIAIOSFODNN7EXAMPLE'
const dirs: string[] = []

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t124-cloud-'))
  dirs.push(dir)
  return dir
}

function recording(stdout = '{"status":"ok"}'): { calls: CliRequest[]; runner: CliRunner } {
  const calls: CliRequest[] = []
  const runner: CliRunner = async (request) => {
    calls.push(request)
    const response: CliResponse = { exitCode: 0, stdout, stderr: '' }
    return response
  }
  return { calls, runner }
}

function readArgs(dir: string, extra: Record<string, unknown> = {}) {
  return {
    provider: 'aws' as const,
    service: 'ecs',
    operation: 'describe-services',
    config_dir: dir,
    ...extra,
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe.skipIf(process.platform !== 'darwin')('T-124 cloud', () => {
  it('capabilities keep the contract', () => {
    expect(cloudTools.map((tool) => tool.id)).toEqual(cloudCapabilities.map((capability) => capability.id))
    expect(cloudReadCapability.tier).toBe(0)
    expect(cloudReadCapability.rungs).toEqual(['T0'])
    expect(cloudReadCapability.dry_run).toBe(true)
    expect(cloudReadCapability.tier_escalation).toEqual([{ trigger: 'prod_cloud_profile', raise_to: 3 }])
    expect(cloudMutateCapability.tier).toBe(3)
    expect(cloudMutateCapability.dry_run).toBe(true)
    expect(cloudMutateCapability.idempotency_key).toBe('dev.cloud.mutate')
    expect(cloudMutateCapability.tier_escalation).toEqual([])
    expect(cloudReadToolJson()).toMatchObject({ type: 'object' })
  })

  it('does not import the harness or docker, and calls the shell public export', () => {
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/@omnis\/dev-docker/)
      expect(text, name).not.toMatch(/dev-infra\/docker/)
      expect(text, name).not.toMatch(/child_process/)
      expect(text, name).not.toMatch(/pty\.openpty/)
    }
    const runner = readFileSync(path.join(import.meta.dirname, 'runner.ts'), 'utf8')
    expect(runner).toContain("from '../../shell/src/index.js'")
    expect(runner).toContain('executeShell')
  })

  it('cloud profile defaults to read-only', async () => {
    const dir = scratch()
    const parsed = cloudReadCapability.args.parse({
      provider: 'aws',
      service: 'ecs',
      operation: 'describe-services',
      config_dir: dir,
    })
    expect(parsed.profile).toBe('readonly')
    const fake = recording()
    const previous = process.env.AWS_SECRET_ACCESS_KEY
    const previousToken = process.env.AWS_SESSION_TOKEN
    process.env.AWS_SECRET_ACCESS_KEY = KEY
    process.env.AWS_SESSION_TOKEN = 'session-token-value'
    try {
      const aws = await executeCloudRead(readArgs(dir), { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner })
      const gcloud = await executeCloudRead(
        { provider: 'gcloud', service: 'run', operation: 'list', config_dir: dir },
        { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
      )
      const az = await executeCloudRead(
        { provider: 'az', service: 'container', operation: 'show', config_dir: dir, resource: ['app'] },
        { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
      )
      expect(aws.ok && gcloud.ok && az.ok).toBe(true)
      expect(fake.calls[0]?.argv).toEqual(['aws', '--profile', 'readonly', 'ecs', 'describe-services', '--output', 'json'])
      expect(fake.calls[1]?.argv).toEqual(['gcloud', '--configuration', 'readonly', 'run', 'list', '--format=json'])
      expect(fake.calls[2]?.argv).toEqual(['az', 'container', 'show', '--output', 'json'])
      for (const call of fake.calls) {
        expect(call.cwd).toBe(dir)
        expect(call.env.HOME).toBe(dir)
        expect(call.env.AWS_PROFILE).toBe('readonly')
        expect(call.env.AWS_SECRET_ACCESS_KEY).toBeUndefined()
        expect(call.env.AWS_SESSION_TOKEN).toBeUndefined()
        expect(JSON.stringify(call.env)).not.toContain(KEY)
      }
    } finally {
      if (previous === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = previous
      if (previousToken === undefined) delete process.env.AWS_SESSION_TOKEN
      else process.env.AWS_SESSION_TOKEN = previousToken
    }
  })

  it('prod cloud profile escalates', async () => {
    const dir = scratch()
    const fake = recording()
    for (const profile of ['prod', 'production', 'prod-admin', 'prod_admin', 'Prod']) {
      const preview = await executeCloudRead(readArgs(dir, { profile }), {
        dryRun: true,
        idempotencyKey: createId('cloud'),
        runner: fake.runner,
      })
      expect(preview.after, profile).toMatchObject({ tier: 3, escalations: ['prod_cloud_profile'], profile })
      const live = await executeCloudRead(readArgs(dir, { profile }), {
        dryRun: false,
        idempotencyKey: createId('cloud'),
        runner: fake.runner,
      })
      expect(live.ok, profile).toBe(false)
      expect(live.error?.code, profile).toBe('E_DENIED')
    }
    expect(fake.calls).toHaveLength(0)
    for (const profile of ['readonly', 'staging', 'my-prod']) {
      const preview = await executeCloudRead(readArgs(dir, { profile }), {
        dryRun: true,
        idempotencyKey: createId('cloud'),
        runner: fake.runner,
      })
      expect(preview.after, profile).toMatchObject({ tier: 0, escalations: [] })
    }
    const smuggled = await executeCloudRead(readArgs(dir, { args: ['--profile', 'prod'] }), {
      dryRun: false,
      idempotencyKey: createId('cloud'),
      runner: fake.runner,
    })
    expect(smuggled.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).toHaveLength(0)
    const allowed = await executeCloudRead(
      readArgs(dir, { profile: 'prod', policy: { allowed_tier: 3, triggers: ['prod_cloud_profile'] } }),
      { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(allowed.ok).toBe(true)
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]?.argv[2]).toBe('prod')
  })

  it('any mutating call needs a tier-3 preview', async () => {
    const dir = scratch()
    const fake = recording()
    const preview = await executeCloudMutate(
      {
        provider: 'aws',
        service: 'ecs',
        operation: 'delete-service',
        resource: ['payments'],
        config_dir: dir,
        profile: 'prod',
      },
      { dryRun: true, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.after).toMatchObject({
      tier: 3,
      profile: 'prod',
      operation: 'delete-service',
      resource: ['payments'],
    })
    expect(preview.undo_unavailable_reason).toBe('dry run applies nothing')
    expect(fake.calls).toHaveLength(0)
    const readPreview = await executeCloudRead(readArgs(dir), {
      dryRun: true,
      idempotencyKey: createId('cloud'),
      runner: fake.runner,
    })
    expect(readPreview.dry_run).toBe(true)
    expect(readPreview.after).toMatchObject({ tier: 0, profile: 'readonly' })
    expect(fake.calls).toHaveLength(0)
  })

  it('the default runner is the shell executor and does not see process secrets', async () => {
    const dir = scratch()
    const stub = path.join(dir, 'aws')
    writeFileSync(
      stub,
      '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$HOME/argv.log"\nprintf \'%s\\n\' "SECRET=${AWS_SECRET_ACCESS_KEY-unset}" >> "$HOME/argv.log"\nprintf \'%s\\n\' \'{"status":"ok"}\'\n',
      { mode: 0o755 },
    )
    const previous = process.env.AWS_SECRET_ACCESS_KEY
    process.env.AWS_SECRET_ACCESS_KEY = KEY
    try {
      const result = await executeCloudRead(
        { ...readArgs(dir), bin: stub },
        { dryRun: false, idempotencyKey: createId('cloud') },
      )
      expect(result.ok).toBe(true)
      const log = readFileSync(path.join(dir, 'argv.log'), 'utf8')
      expect(log).toContain('--profile')
      expect(log).toContain('readonly')
      expect(log).toContain('--output')
      expect(log).toContain('SECRET=unset')
      expect(log).not.toContain(KEY)
      expect(JSON.stringify(result)).not.toContain(KEY)
    } finally {
      if (previous === undefined) delete process.env.AWS_SECRET_ACCESS_KEY
      else process.env.AWS_SECRET_ACCESS_KEY = previous
    }
  })

  it('dev.cloud.read rejects a mutating verb', async () => {
    const dir = scratch()
    const fake = recording()
    const result = await executeCloudRead(readArgs(dir, { operation: 'delete-service' }), {
      dryRun: false,
      idempotencyKey: createId('cloud'),
      runner: fake.runner,
    })
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('the operation is not in the read-only allowlist')
    expect(fake.calls).toHaveLength(0)
  })

  it('dev.cloud.mutate does not run without confirmation', async () => {
    const dir = scratch()
    const fake = recording()
    const result = await executeCloudMutate(
      { provider: 'az', service: 'group', operation: 'delete', resource: ['app'], config_dir: dir },
      { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe('tier 3 requires confirmation before the CLI runs')
    expect(fake.calls).toHaveLength(0)
    const confirmed = await executeCloudMutate(
      {
        provider: 'az',
        service: 'group',
        operation: 'delete',
        resource: ['app'],
        config_dir: dir,
        policy: { allowed_tier: 3, triggers: [] },
      },
      { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.undo_unavailable_reason).toBe('a cloud mutation has no general undo')
    expect(fake.calls).toHaveLength(1)
  })

  it('no argument lowers a tier', async () => {
    const dir = scratch()
    const fake = recording()
    const preview = await executeCloudMutate(
      {
        provider: 'aws',
        profile: 'readonly',
        service: 's3',
        operation: 'list-buckets',
        resource: ['logs'],
        config_dir: dir,
        policy: { allowed_tier: 0, triggers: [] },
      },
      { dryRun: true, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(preview.after).toMatchObject({ tier: 3, profile: 'readonly', operation: 'list-buckets' })
    const live = await executeCloudMutate(
      {
        provider: 'aws',
        profile: 'readonly',
        service: 's3',
        operation: 'list-buckets',
        resource: ['logs'],
        config_dir: dir,
        policy: { allowed_tier: 0, triggers: [] },
      },
      { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner },
    )
    expect(live.error?.code).toBe('E_DENIED')
    expect(fake.calls).toHaveLength(0)
    const controller = new AbortController()
    controller.abort()
    const aborted = await executeCloudMutate(
      {
        provider: 'aws',
        service: 's3',
        operation: 'delete-bucket',
        resource: ['logs'],
        config_dir: dir,
        policy: { allowed_tier: 3, triggers: [] },
      },
      { dryRun: false, idempotencyKey: createId('cloud'), runner: fake.runner, signal: controller.signal },
    )
    expect(aborted.error?.code).toBe('E_TIMEOUT')
    expect(fake.calls).toHaveLength(0)
  })

  it('logs and results omit secrets', async () => {
    const dir = scratch()
    const fake = recording(`{"status":"ok","token":"${KEY}","note":"${KEY}"}`)
    const lines: string[] = []
    const stop = tapLogs((line) => lines.push(line))
    try {
      const result = await executeCloudRead(readArgs(dir), {
        dryRun: false,
        idempotencyKey: createId('cloud'),
        runner: fake.runner,
      })
      const packed = JSON.stringify(result) + lines.join('\n')
      expect(packed).not.toContain(KEY)
      expect(packed).not.toContain('session-token')
      expect(result.ok).toBe(true)
    } finally {
      stop()
    }
  })
})

function cloudReadToolJson(): Record<string, unknown> {
  return cloudTools[0]!.args.toJSONSchema()
}
