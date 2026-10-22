import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { swiftc } from '@omnis/shared/testing/swift'
import { testGrant } from '@omnis/shared/testing/grant'
import type { Grant } from '@omnis/shared'
import { createLogger } from '../../../../../shared/src/index.js'
import type { ErrorCode } from '../../../../../capability-spec/src/index.js'
import {
  POWER_HELPER_METHODS,
  batteryCapability,
  createLiveHost,
  createPowerTools,
  profileCapability,
  profileCommand,
  resourcesCapability,
  transitionCapability,
  transitionCommand,
  type CommandRunner,
  type PowerHost,
  type PowerReading,
} from './power.js'

/** The executor's grant after a click. Pass `null` for a call that carries none. */
const ctx = (dryRun: boolean, idempotencyKey?: string, grant: Grant | null = testGrant()) => ({
  dryRun,
  idempotencyKey,
  grant: grant ?? undefined,
  signal: undefined,
})

function reading(profile: 'low_power' | 'balanced'): PowerReading {
  return {
    profile,
    privileged: false,
    battery: {
      percent: 72,
      source: 'battery',
      charging: false,
      minutes_remaining: 140,
      health: 'normal',
      cycles: 210,
    },
    consumers: [{ name: 'sk-shouldnotleak', watts: 4 }],
    cpu_percent: 22,
    per_core: [10, 30, 20],
    used_bytes: 8000,
    cached_bytes: 1000,
    free_bytes: 4000,
    read_bytes_per_sec: 100,
    write_bytes_per_sec: 50,
    gpu_percent: 3,
    anomalies: [{ name: 'sk-shouldnotleak /tmp/NOT_A_SUMMARY_NAME', cpu_percent: 90, memory_bytes: 10 }],
    raw: 'RAW_VM_STAT_MARKER',
  }
}

function memoryHost(options?: { failRead?: ErrorCode; privileged?: boolean }): PowerHost & {
  calls: string[]
  profile: () => 'low_power' | 'balanced'
} {
  const state = { profile: 'balanced' as 'low_power' | 'balanced', calls: [] as string[] }
  return {
    calls: state.calls,
    profile: () => state.profile,
    async read() {
      state.calls.push('read')
      if (options?.failRead) return { ok: false, code: options.failRead }
      return { ok: true, value: { ...reading(state.profile), privileged: options?.privileged ?? false } }
    },
    async setProfile(profile) {
      state.calls.push('set')
      state.profile = profile
      return { ok: true, value: true }
    },
    async applyTransition(action) {
      state.calls.push(`apply:${action}`)
      return { ok: true, value: true }
    },
  }
}

function scriptedRunner(calls: string[][]): CommandRunner {
  return async (argv) => {
    calls.push([...argv])
    if (argv[0] === '/usr/bin/pmset' && argv[1] === '-g' && argv.length === 2) {
      return { status: 0, stdout: 'lowpowermode         0\n' }
    }
    if (argv[0] === '/usr/bin/pmset' && argv.includes('batt')) {
      return {
        status: 0,
        stdout: "Now drawing from 'Battery Power'\n -InternalBattery-0\t21%; discharging; 0:36 remaining\nRAW_VM_STAT_MARKER\n",
      }
    }
    if (argv.includes('AppleSmartBattery')) {
      return { status: 0, stdout: '"CycleCount" = 12\n"MaxCapacity" = 90\n"DesignCapacity" = 100\n' }
    }
    if (argv[0] === '/usr/bin/vm_stat') {
      return {
        status: 0,
        stdout:
          'page size of 16384 bytes\nPages free: 10.\nPages active: 20.\nPages inactive: 30.\nPages wired down: 40.\nRAW_VM_STAT_MARKER\n',
      }
    }
    if (argv[0] === '/bin/ps') return { status: 0, stdout: '  4.0  8 RAW_VM_STAT_MARKER\n' }
    if (argv.includes('hw.ncpu')) return { status: 0, stdout: '8\n' }
    if (argv[0] === '/usr/sbin/iostat') return { status: 0, stdout: 'KB/t tps MB/s\n1.0 1 2.00\n' }
    return { status: 0, stdout: '' }
  }
}

function tool(id: string, host?: PowerHost, now?: () => number, logger?: ReturnType<typeof createLogger>) {
  const found = createPowerTools({ host, now, logger, os: 'darwin' }).find((item) => item.id === id)
  if (!found) throw new Error(`missing ${id}`)
  return found
}

describe('T-104 native power and diagnostics', () => {
  it('Shutdown is tier 3', async () => {
    expect(transitionCapability.tier).toBe(3)
    expect(transitionCapability.tier_escalation).toEqual([])
    const host = memoryHost()
    const transition = tool('native.power.transition', host)
    expect(transition.tier).toBe(3)
    const denied = await transition.run({ action: 'shutdown', when: { kind: 'now' } }, ctx(false, 'deny', null))
    expect(denied.ok).toBe(false)
    expect(denied.error).toEqual({ code: 'E_DENIED', explanation: 'the call carries no grant for this tier', required_tier: 3, required_triggers: [] })
    expect(host.calls).toEqual([])
    const sleep = await transition.run({ action: 'sleep', force: true, when: { kind: 'now' } }, ctx(true, 'sleep'))
    expect(sleep.ok).toBe(true)
    expect(transition.tier).toBe(3)
    expect(host.calls).toEqual([])
  })

  it('timed actions use the scheduler, not shell sleep', async () => {
    const host = memoryHost()
    const transition = tool('native.power.transition', host, () => 0)
    const started = Date.now()
    const result = await transition.run(
      { action: 'shutdown', when: { kind: 'delay', seconds: 3600 } },
      ctx(true, 'later'),
    )
    expect(Date.now() - started).toBeLessThan(1000)
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    expect(result.after).toEqual({
      action: 'shutdown',
      force: false,
      mechanism: 'harness_scheduler',
      delay_seconds: 3600,
      run_at: '1970-01-01T01:00:00.000Z',
    })
    const conditional = await transition.run(
      { action: 'restart', when: { kind: 'after_exit', pid: 44 } },
      ctx(false, 'after-render'),
    )
    expect(conditional.ok).toBe(true)
    expect(conditional.after).toEqual({
      action: 'restart',
      force: false,
      mechanism: 'harness_scheduler',
      after_pid: 44,
    })
    expect(conditional.undo_handle).toBeNull()
    const unconfirmed = await transition.run(
      { action: 'shutdown', when: { kind: 'delay', seconds: 30 } },
      ctx(false, 'no', null),
    )
    expect(unconfirmed.error?.code).toBe('E_DENIED')
    expect(host.calls).toEqual([])
    const source = readFileSync(new URL('./power.ts', import.meta.url), 'utf8')
    const swift = readFileSync(
      path.resolve(import.meta.dirname, '../../../helpers/macos-swift/Sources/Power.swift'),
      'utf8',
    )
    for (const text of [source, swift]) {
      expect(text).not.toMatch(/\bcaffeinate\b/)
      expect(text).not.toMatch(/shutdown\s+-[^\n']*\+/)
      expect(text).not.toMatch(/\bsleep\s*\(/)
    }
  })

  it('metrics are summarized, not dumped raw', async () => {
    const host = memoryHost()
    const resources = tool('native.diag.resources', host)
    const result = await resources.run({}, ctx(false, 'metrics'))
    expect(result.ok).toBe(true)
    expect(result.before).toEqual(result.after)
    expect(result.after).toEqual({
      cpu_percent: 22,
      per_core: [10, 30, 20],
      memory: { used_bytes: 8000, cached_bytes: 1000, free_bytes: 4000 },
      disk: { read_bytes_per_sec: 100, write_bytes_per_sec: 50 },
      gpu_percent: 3,
      anomalies: [{ name: 'process', cpu_percent: 90, memory_bytes: 10 }],
    })
    const encoded = JSON.stringify(result)
    expect(encoded).not.toContain('RAW_VM_STAT_MARKER')
    expect(encoded).not.toContain('sk-')
    expect(encoded).not.toContain('NOT_A_SUMMARY_NAME')
    expect(host.calls).toEqual(['read'])
  })

  it('native.power.transition failure: hibernate is unsupported', async () => {
    const host = memoryHost()
    const result = await tool('native.power.transition', host).run({ action: 'hibernate' }, ctx(true, 'hib'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'macOS has no separate hibernate transition',
    })
    expect(host.calls).toEqual([])
  })

  it('native.power.profile failure: high performance is unsupported', async () => {
    const host = memoryHost()
    const result = await tool('native.power.profile', host).run({ profile: 'high_performance' }, ctx(true, 'hp'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'macOS exposes Low Power Mode and the balanced default, not a High Performance profile',
    })
    expect(host.profile()).toBe('balanced')
    expect(host.calls).toEqual([])
  })

  it('native.power.battery failure: process energy without privilege is denied', async () => {
    const host = memoryHost()
    const result = await tool('native.power.battery', host).run({ include_processes: true }, ctx(false, 'batt'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_DENIED',
      explanation: 'per-process energy needs a privileged reading',
    })
    expect(JSON.stringify(result)).not.toContain('sk-')
  })

  it('native.diag.resources failure: a denied read', async () => {
    const host = memoryHost({ failRead: 'E_DENIED' })
    const result = await tool('native.diag.resources', host).run({}, ctx(false, 'denied'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'permission was refused' })
    expect(result.undo_handle).toBeNull()
    expect(result.undo_unavailable_reason).toBe('the call failed before a reversible change was committed')
  })

  it('contract fields, dry_run, undo, and idempotency', async () => {
    expect(transitionCapability).toMatchObject({
      id: 'native.power.transition',
      tier: 3,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'native.power.transition',
      tier_escalation: [],
    })
    expect(profileCapability).toMatchObject({ tier: 1, dry_run: true, rungs: ['T0'], tier_escalation: [] })
    expect(batteryCapability).toMatchObject({ tier: 0, dry_run: false, rungs: ['T0'] })
    expect(resourcesCapability).toMatchObject({ tier: 0, dry_run: false, rungs: ['T0'] })
    expect(POWER_HELPER_METHODS).toEqual(['power.transition', 'power.profile', 'power.battery', 'power.resources'])

    const host = memoryHost()
    const transition = tool('native.power.transition', host)
    const preview = await transition.run(
      { action: 'shutdown', force: true, when: { kind: 'now' } },
      ctx(true, 'preview'),
    )
    expect(preview).toMatchObject({
      ok: true,
      dry_run: true,
      before: null,
      after: { action: 'shutdown', force: true, mechanism: 'preview' },
      undo_handle: null,
      undo_unavailable_reason: 'dry run applies nothing',
    })
    expect(host.calls).toEqual([])
    expect(transition.args.toJSONSchema()).toMatchObject({ type: 'object' })

    const first = await transition.run(
      { action: 'shutdown', when: { kind: 'now' } },
      ctx(false, 'same'),
    )
    const second = await transition.run(
      { action: 'shutdown', when: { kind: 'now' } },
      ctx(false, 'same'),
    )
    expect(first.ok).toBe(true)
    expect(first.after).toEqual({ action: 'shutdown', force: false, mechanism: 'helper', applied: true })
    expect(first.undo_handle).toBeNull()
    expect(first.undo_unavailable_reason).toBe('a power transition cannot be undone by the tool')
    expect(second).toEqual(first)
    expect(host.calls).toEqual(['apply:shutdown'])

    const profile = tool('native.power.profile', host)
    const dry = await profile.run({ profile: 'low_power' }, ctx(true, 'dry-profile'))
    expect(dry.dry_run).toBe(true)
    expect(dry.undo_handle).toBeNull()
    expect(host.profile()).toBe('balanced')
    const changed = await profile.run({ profile: 'low_power' }, ctx(false, 'set-1'))
    expect(changed.before).toEqual({ profile: 'balanced' })
    expect(changed.after).toEqual({ profile: 'low_power' })
    expect(changed.undo_handle).toBe('power.profile:balanced')
    expect(host.profile()).toBe('low_power')
    const restored = await profile.run({ undo_handle: 'power.profile:balanced' }, ctx(false, 'set-2'))
    expect(restored.ok).toBe(true)
    expect(restored.after).toEqual({ profile: 'balanced' })
    expect(host.profile()).toBe('balanced')
    const leaked = await profile.run({ undo_handle: 'power.profile:sk-shouldnotleak' }, ctx(false, 'bad-undo'))
    expect(leaked.error?.code).toBe('E_UNSUPPORTED')
    expect(JSON.stringify(leaked)).not.toContain('sk-')
  })

  it('a voice approval or a lower grant never performs a power transition, and a dry run reports tier 3', async () => {
    const host = memoryHost()
    const transition = tool('native.power.transition', host)
    const voice = await transition.run({ action: 'shutdown', when: { kind: 'now' } }, ctx(false, 'v', testGrant({ method: 'voice' })))
    expect(voice.error).toMatchObject({ code: 'E_DENIED', required_tier: 3 })
    const low = await transition.run({ action: 'shutdown', when: { kind: 'now' } }, ctx(false, 'l', testGrant({ tier: 2, method: 'auto' })))
    expect(low.error).toMatchObject({ code: 'E_DENIED', required_tier: 3 })
    const timed = await transition.run({ action: 'shutdown', when: { kind: 'delay', seconds: 30 } }, ctx(false, 't', testGrant({ method: 'voice' })))
    expect(timed.error?.code).toBe('E_DENIED')
    expect(host.calls).toEqual([])
    const dry = await transition.run({ action: 'shutdown', when: { kind: 'now' } }, ctx(true, 'd', null))
    expect(dry).toMatchObject({ ok: true, required_tier: 3, required_triggers: [] })
    expect(() => transition.args.parse({ action: 'shutdown', confirmed: true })).toThrow()
  })

  it('confirmed shutdown records the helper argv and previews do not', async () => {
    expect(transitionCommand('sleep')).toEqual(['/usr/bin/pmset', 'sleepnow'])
    expect(transitionCommand('restart')).toEqual(['/sbin/shutdown', '-r', 'now'])
    expect(transitionCommand('shutdown')).toEqual(['/sbin/shutdown', '-h', 'now'])
    expect(profileCommand('low_power')).toEqual(['/usr/bin/pmset', '-a', 'lowpowermode', '1'])
    const calls: string[][] = []
    const host = createLiveHost(scriptedRunner(calls))
    const transition = tool('native.power.transition', host)
    const preview = await transition.run(
      { action: 'shutdown', when: { kind: 'now' } },
      ctx(true, 'preview-live'),
    )
    expect(preview.ok).toBe(true)
    expect(preview.after).toEqual({ action: 'shutdown', force: false, mechanism: 'preview' })
    const denied = await transition.run({ action: 'restart', force: true, when: { kind: 'now' } }, ctx(false, 'denied-live', null))
    expect(denied.error).toEqual({ code: 'E_DENIED', explanation: 'the call carries no grant for this tier', required_tier: 3, required_triggers: [] })
    expect(transition.tier).toBe(3)
    const applied = await transition.run(
      { action: 'shutdown', when: { kind: 'now' } },
      ctx(false, 'live-off'),
    )
    expect(applied.ok).toBe(true)
    expect(applied.after).toEqual({ action: 'shutdown', force: false, mechanism: 'helper', applied: true })
    expect(calls).toEqual([['/sbin/shutdown', '-h', 'now']])
    const resources = await tool('native.diag.resources', host).run({}, ctx(false, 'live-metrics'))
    expect(resources.ok).toBe(true)
    const encoded = JSON.stringify(resources)
    expect(encoded).not.toContain('RAW_VM_STAT_MARKER')
    expect(encoded).not.toContain('sk-')
    const profileCalls: string[][] = []
    const blocked = createLiveHost(scriptedRunner(profileCalls))
    const high = await tool('native.power.profile', blocked).run({ profile: 'high_performance' }, ctx(false, 'hp'))
    expect(high.error?.code).toBe('E_UNSUPPORTED')
    expect(profileCalls).toEqual([])
  })

  it('logs omit sampler output', async () => {
    const lines: string[] = []
    const logger = createLogger((line) => lines.push(line))
    const resources = tool('native.diag.resources', memoryHost(), undefined, logger)
    const result = await resources.run({}, ctx(false, 'log'))
    expect(result.ok).toBe(true)
    const text = lines.join('\n')
    expect(text).not.toContain('RAW_VM_STAT_MARKER')
    expect(text).not.toContain('NOT_A_SUMMARY_NAME')
    expect(text).not.toContain('sk-')
  })

  it.skipIf(process.platform !== 'darwin')('swift helper refuses live power changes and drops raw metrics', async () => {
    const work = mkdtempSync(path.join(tmpdir(), 'omnis-t104-'))
    try {
      const helper = path.resolve(import.meta.dirname, '../../../helpers/macos-swift')
      const binary = path.join(work, 'power-tests')
      await swiftc([
          '-parse-as-library',
          '-o',
          binary,
          path.join(helper, 'Sources/JSON.swift'),
          path.join(helper, 'Sources/Power.swift'),
          path.join(helper, 'Tests/PowerTests.swift'),
        ])
      const output = execFileSync(binary, { encoding: 'utf8' })
      expect(output).toContain('PASS live shutdown records helper argv')
      expect(output).toContain('PASS live metrics drop sampler text')
      expect(output).toContain('PASS metrics drop raw sampler output')
      expect(output).toContain('PASS hibernate is unsupported')
      expect(output).toContain('PASS timed transition names the scheduler')
    } finally {
      rmSync(work, { recursive: true, force: true })
    }
  }, 120_000)
})
