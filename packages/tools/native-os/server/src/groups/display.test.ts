import { beforeEach, describe, expect, it } from 'vitest'
import { CapabilitySchema, ToolResultSchema } from '../../../../../capability-spec/src/index.js'
import type { HelperSession, HelperToolResult } from '../bridge.js'
import type {
  DisplayClock,
  DisplayHost,
  DisplayValue,
  ModeState,
  NightShiftState,
} from './display.js'
import {
  MODE_REVERT_MS,
  createDisplayTools,
  createHelperDisplayHost,
  register,
  resetDisplayRuntime,
} from './display.js'

const available = [
  { width: 1920, height: 1080, refresh_hz: 60, rotation: 0 as const },
  { width: 1280, height: 720, refresh_hz: 60, rotation: 0 as const },
]

class ManualClock implements DisplayClock {
  nowMs = 0
  delays: number[] = []
  private queue: { at: number; run: () => Promise<void>; cancelled: boolean }[] = []

  now(): number {
    return this.nowMs
  }

  schedule(delayMs: number, run: () => Promise<void>): { cancel(): void } {
    this.delays.push(delayMs)
    const entry = { at: this.nowMs + delayMs, run, cancelled: false }
    this.queue.push(entry)
    return {
      cancel() {
        entry.cancelled = true
      },
    }
  }

  async advance(ms: number): Promise<void> {
    this.nowMs += ms
    const due = this.queue.filter((entry) => !entry.cancelled && entry.at <= this.nowMs)
    for (const entry of due) entry.cancelled = true
    for (const entry of due) await entry.run()
  }
}

class MemoryDisplay {
  calls: string[] = []
  builtin = 40
  external = 80
  ddc = true
  night: NightShiftState = {
    enabled: false,
    kelvin: 4500,
    schedule: 'off',
    schedule_start: null,
    schedule_end: null,
  }
  mode: ModeState = {
    target: 'builtin',
    width: 1920,
    height: 1080,
    refresh_hz: 60,
    rotation: 0,
    arrangement: 'extend',
    available,
  }

  host: DisplayHost = {
    readBrightness: async (input) => {
      this.calls.push('brightness.read')
      if (input.target === 'external' && !this.ddc) return fail('ddc')
      return ok({ target: input.target, percent: input.target === 'builtin' ? this.builtin : this.external })
    },
    setBrightness: async (input) => {
      this.calls.push('brightness.set')
      if (input.target === 'external' && !this.ddc) return fail('ddc')
      if (input.target === 'builtin') this.builtin = input.percent
      else this.external = input.percent
      return ok({ target: input.target, percent: input.percent })
    },
    readNightShift: async () => {
      this.calls.push('night.read')
      return ok({ ...this.night })
    },
    setNightShift: async (input) => {
      this.calls.push('night.set')
      if (input.kelvin !== null && this.night.kelvin === null) return fail('kelvin')
      this.night = { ...input }
      return ok({ ...this.night })
    },
    readMode: async () => {
      this.calls.push('mode.read')
      return ok(cloneMode(this.mode))
    },
    setMode: async (input) => {
      this.calls.push('mode.set')
      this.mode = { ...this.mode, ...input.mode, target: input.target }
      return ok(cloneMode(this.mode))
    },
    revertMode: async (input) => {
      this.calls.push('mode.revert')
      this.mode = { ...this.mode, ...input.mode, target: input.target }
      return ok(cloneMode(this.mode))
    },
  }
}

function ok<T>(state: T): DisplayValue<T> {
  return { ok: true, state }
}

function fail(limitation: 'ddc' | 'kelvin'): DisplayValue<never> {
  return { ok: false, code: 'E_UNSUPPORTED', limitation }
}

function cloneMode(mode: ModeState): ModeState {
  return { ...mode, available: mode.available.map((item) => ({ ...item })) }
}

function helperOk(state: unknown): HelperToolResult {
  return {
    ok: true,
    dry_run: false,
    before: state,
    after: state,
    undo_handle: null,
    undo_unavailable_reason: 'a read changes nothing',
  }
}

function helperFail(explanation: string, code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' = 'E_UNSUPPORTED'): HelperToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the change was not applied',
    error: { code, explanation },
  }
}

function live(id: string) {
  return { dryRun: false, idempotencyKey: id, signal: undefined }
}

function dry() {
  return { dryRun: true, idempotencyKey: undefined, signal: undefined }
}

function checked<T>(value: T): T {
  ToolResultSchema.parse(value)
  return value
}

beforeEach(() => {
  resetDisplayRuntime()
})

describe('T-102 native display capabilities', () => {
  it('display capabilities declare tier, rungs, dry_run, and idempotency', () => {
    const clock = new ManualClock()
    const tools = createDisplayTools(new MemoryDisplay().host, clock)
    expect(tools.map((item) => item.id)).toEqual([
      'native.display.set_brightness',
      'native.display.night_shift',
      'native.display.set_mode',
    ])
    for (const item of tools) {
      const parsed = CapabilitySchema.parse({
        id: item.id,
        tier: item.tier,
        rungs: [...item.rungs],
        dry_run: item.dry_run,
        idempotency_key: item.idempotency_key,
        tier_escalation: item.tier_escalation.map((rule) => ({ ...rule })),
      })
      expect(parsed.tier).toBe(1)
      expect(parsed.dry_run).toBe(true)
      expect(parsed.idempotency_key).toBe(`${item.id}:declared`)
      expect(parsed.tier_escalation).toEqual([])
      expect(item.tier).not.toBe(3)
    }
    expect(tools[0]?.rungs).toEqual(['T0', 'T4'])
    expect(tools[1]?.rungs).toEqual(['T0', 'T4'])
    expect(tools[2]?.rungs).toEqual(['T0'])
    expect(MODE_REVERT_MS).toBe(15_000)
    expect(tools[0]?.args.toJSONSchema()).toMatchObject({ additionalProperties: false })
    expect(() => tools[0]?.args.parse({ target: 'builtin', percent: 10, tier: 0 })).toThrow(
      'arguments do not match the schema',
    )
  })

  it('Brightness is read before it is set', async () => {
    const calls: { method: string; dryRun: boolean | undefined; percent?: string }[] = []
    const session: HelperSession = {
      async call(request) {
        calls.push({
          method: request.method,
          dryRun: request.dry_run,
          percent: request.params?.percent,
        })
        if (request.method === 'display.brightness.read') return helperOk({ target: 'builtin', percent: 40 })
        if (request.method === 'display.brightness.set') return helperOk({ target: 'builtin', percent: 70 })
        return helperFail('the helper does not implement that method')
      },
      close() {},
    }
    const brightness = createDisplayTools(createHelperDisplayHost(session), new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const preview = checked(
      await brightness.run(brightness.args.parse({ target: 'builtin', percent: 70 }), dry()),
    )
    expect(preview).toMatchObject({
      ok: true,
      dry_run: true,
      before: { target: 'builtin', percent: 40 },
      after: { target: 'builtin', percent: 70 },
      undo_handle: null,
    })
    expect(calls.map((call) => call.method)).toEqual(['display.brightness.read'])
    const result = checked(
      await brightness.run({ target: 'builtin', percent: 70 }, live('brightness-set')),
    )
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(false)
    expect(result.before).toEqual({ target: 'builtin', percent: 40 })
    expect(result.after).toEqual({ target: 'builtin', percent: 70 })
    expect(result.undo_handle).toMatch(/^und_/)
    expect(calls.map((call) => call.method)).toEqual([
      'display.brightness.read',
      'display.brightness.read',
      'display.brightness.set',
    ])
    expect(calls[2]).toMatchObject({ dryRun: false, percent: '70' })
    expect(calls[0]?.dryRun).toBe(true)
    const again = checked(await brightness.run({ target: 'builtin', percent: 70 }, live('brightness-set')))
    expect(again.undo_handle).toBe(result.undo_handle)
    expect(calls.filter((call) => call.method === 'display.brightness.set')).toHaveLength(1)
  })

  it('a retried relative brightness change is not applied twice', async () => {
    const memory = new MemoryDisplay()
    memory.builtin = 80
    const brightness = createDisplayTools(memory.host, new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const first = checked(await brightness.run({ target: 'builtin', delta: -20 }, live('relative')))
    expect(first.before).toEqual({ target: 'builtin', percent: 80 })
    expect(first.after).toEqual({ target: 'builtin', percent: 60 })
    expect(memory.builtin).toBe(60)
    const second = checked(await brightness.run({ target: 'builtin', delta: -20 }, live('relative')))
    expect(second.after).toEqual({ target: 'builtin', percent: 60 })
    expect(memory.builtin).toBe(60)
    expect(memory.calls.filter((call) => call === 'brightness.set')).toEqual(['brightness.set'])
  })

  it('undo restores the brightness that was read', async () => {
    const memory = new MemoryDisplay()
    const brightness = createDisplayTools(memory.host, new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const applied = checked(await brightness.run({ target: 'builtin', percent: 70 }, live('apply')))
    expect(memory.builtin).toBe(70)
    const restored = checked(
      await brightness.run({ target: 'builtin', undo_handle: applied.undo_handle }, live('undo')),
    )
    expect(restored.ok).toBe(true)
    expect(restored.after).toEqual({ target: 'builtin', percent: 40 })
    expect(memory.builtin).toBe(40)
  })

  it('a live brightness change without an idempotency key is refused', async () => {
    const memory = new MemoryDisplay()
    const brightness = createDisplayTools(memory.host, new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const result = checked(
      await brightness.run({ target: 'builtin', percent: 10 }, { dryRun: false, idempotencyKey: undefined, signal: undefined }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'a mutation requires an idempotency key on the call',
    })
    expect(memory.calls).toEqual([])
  })

  it('DDC failure reports a clear limitation', async () => {
    const calls: string[] = []
    const session: HelperSession = {
      async call(request) {
        calls.push(request.method)
        if (request.method === 'display.brightness.read') {
          return helperFail('DDC/CI is not supported by this external monitor or dock')
        }
        return helperOk({ target: 'external', percent: 100 })
      },
      close() {},
    }
    const brightness = createDisplayTools(createHelperDisplayHost(session), new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const result = checked(
      await brightness.run({ target: 'external', percent: 20 }, live('ddc')),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'DDC/CI is not supported by this external monitor or dock',
    })
    expect(calls).toEqual(['display.brightness.read'])
    expect(JSON.stringify(result)).not.toContain('percent":20')
  })

  it('night_shift is read back after it is set', async () => {
    const memory = new MemoryDisplay()
    const night = createDisplayTools(memory.host, new ManualClock())[1]
    if (!night) throw new Error('missing night shift')
    const result = checked(await night.run({ enabled: true }, live('night-on')))
    expect(result.before).toMatchObject({ enabled: false, kelvin: 4500 })
    expect(result.after).toMatchObject({ enabled: true, kelvin: 4500 })
    expect(memory.calls).toEqual(['night.read', 'night.set'])
    expect(memory.night.enabled).toBe(true)
  })

  it('night_shift returns E_UNSUPPORTED when Kelvin is not exposed', async () => {
    const memory = new MemoryDisplay()
    memory.night.kelvin = null
    const night = createDisplayTools(memory.host, new ManualClock())[1]
    if (!night) throw new Error('missing night shift')
    const result = checked(await night.run({ kelvin: 2700 }, live('kelvin')))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'Kelvin granularity is not exposed by CoreBrightness',
    })
    expect(result.before).toMatchObject({ kelvin: null })
    expect(memory.calls).toEqual(['night.read'])
    expect(JSON.stringify(result)).not.toContain('2700')
  })

  it('an unconfirmed mode change reverts after 15s', async () => {
    const memory = new MemoryDisplay()
    const clock = new ManualClock()
    const mode = createDisplayTools(memory.host, clock)[2]
    if (!mode) throw new Error('missing mode')
    const args = { target: 'builtin', width: 1280, height: 720, refresh_hz: 60 }
    const preview = checked(await mode.run(args, dry()))
    expect(preview.dry_run).toBe(true)
    expect(preview.undo_handle).toBeNull()
    expect(memory.mode.width).toBe(1920)
    expect(clock.delays).toEqual([])
    const result = checked(await mode.run(args, live('mode')))
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(false)
    expect(result.undo_handle).toMatch(/^und_/)
    expect(result.before).toMatchObject({ width: 1920, height: 1080 })
    expect(result.after).toMatchObject({ width: 1280, height: 720 })
    expect(memory.mode.width).toBe(1280)
    expect(clock.delays).toEqual([15_000])
    await clock.advance(14_999)
    expect(memory.mode.width).toBe(1280)
    await clock.advance(1)
    expect(memory.mode.width).toBe(1920)
    expect(memory.mode.height).toBe(1080)
    expect(memory.calls).toContain('mode.revert')
  })

  it('confirming a mode change cancels the 15s revert', async () => {
    const memory = new MemoryDisplay()
    const clock = new ManualClock()
    const mode = createDisplayTools(memory.host, clock)[2]
    if (!mode) throw new Error('missing mode')
    const applied = checked(
      await mode.run({ target: 'builtin', width: 1280, height: 720, refresh_hz: 60 }, live('mode-keep')),
    )
    const confirmed = checked(
      await mode.run({ target: 'builtin', undo_handle: applied.undo_handle, confirmed: true }, live('mode-confirm')),
    )
    expect(confirmed.ok).toBe(true)
    expect(memory.mode.width).toBe(1280)
    await clock.advance(15_000)
    expect(memory.mode.width).toBe(1280)
    expect(memory.calls).not.toContain('mode.revert')
    expect(mode.tier).toBe(1)
  })

  it('set_mode returns E_UNSUPPORTED when the mode is not available', async () => {
    const memory = new MemoryDisplay()
    const mode = createDisplayTools(memory.host, new ManualClock())[2]
    if (!mode) throw new Error('missing mode')
    const result = checked(
      await mode.run({ target: 'builtin', width: 3840, height: 2160, refresh_hz: 60 }, live('missing-mode')),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'the requested resolution, refresh rate, or rotation is not available on this display',
    })
    expect(memory.mode.width).toBe(1920)
    expect(memory.calls).toEqual(['mode.read'])
  })

  it('virtual desktops return E_UNSUPPORTED', async () => {
    const memory = new MemoryDisplay()
    const mode = createDisplayTools(memory.host, new ManualClock())[2]
    if (!mode) throw new Error('missing mode')
    const result = checked(await mode.run({ target: 'builtin', spaces: true }, live('spaces')))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C.',
    })
    expect(memory.calls).toEqual([])
    expect(memory.mode.width).toBe(1920)
    expect(mode.tier).toBe(1)
  })

  it('secrets are not copied into display results', async () => {
    const calls: string[] = []
    const session: HelperSession = {
      async call(request) {
        calls.push(request.method)
        return helperFail('sk-shouldnotleak DDC failed at /Users/secret')
      },
      close() {},
    }
    const brightness = createDisplayTools(createHelperDisplayHost(session), new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const leaked = checked(await brightness.run({ target: 'builtin', percent: 30 }, live('secret-helper')))
    expect(leaked.error?.explanation).toBe('the display helper rejected the request')
    expect(JSON.stringify(leaked)).not.toContain('sk-shouldnotleak')
    expect(JSON.stringify(leaked)).not.toContain('/Users/secret')
    const extra = checked(
      await brightness.run({ target: 'builtin', percent: 30, token: 'sk-shouldnotleak' }, live('secret-args')),
    )
    expect(extra.error?.explanation).toBe('arguments do not match the schema')
    expect(JSON.stringify(extra)).not.toContain('sk-shouldnotleak')
    const smuggled = checked(
      await brightness.run({ target: 'builtin', percent: 30 }, live('secret-state')),
    )
    expect(smuggled.ok).toBe(false)
    expect(calls.every((method) => method === 'display.brightness.read')).toBe(true)
  })

  it('a helper state with an extra field is not copied', async () => {
    const session: HelperSession = {
      async call() {
        return helperOk({ target: 'builtin', percent: 40, file_body: 'sk-shouldnotleak' })
      },
      close() {},
    }
    const brightness = createDisplayTools(createHelperDisplayHost(session), new ManualClock())[0]
    if (!brightness) throw new Error('missing brightness')
    const result = checked(await brightness.run({ target: 'builtin' }, live('read-extra')))
    expect(result.ok).toBe(false)
    expect(result.error?.explanation).toBe('the display helper response does not match the contract')
    expect(JSON.stringify(result)).not.toContain('sk-shouldnotleak')
    expect(JSON.stringify(result)).not.toContain('file_body')
  })

  it('register adds each display capability exactly once', () => {
    const added: string[] = []
    const server = {
      add(tool: { id: string }) {
        added.push(tool.id)
      },
    }
    register(server)
    expect([...added].sort()).toEqual([
      'native.display.night_shift',
      'native.display.set_brightness',
      'native.display.set_mode',
    ])
    expect(new Set(added).size).toBe(added.length)
    expect(added).toEqual(createDisplayTools(new MemoryDisplay().host, new ManualClock()).map((item) => item.id))
  })
})
