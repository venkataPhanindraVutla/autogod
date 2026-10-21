import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { spawnHelper, type HelperSession, type HelperToolResult } from './bridge.js'
import { closeLiveHelperSession } from './helper-session.js'
import { createAudioTools } from './groups/audio.js'
import { defaultDisplayHost, createDisplayTools } from './groups/display.js'
import { createPowerTools, defaultPowerHost, type CommandRunner } from './groups/power.js'
import type { NativeOsTool } from './registry.js'

/**
 * T-106 lane L1: power, audio and display through the real compiled helper, served from
 * OMNIS_<GROUP>_FIXTURE files. Nothing here opens a real audio device, display or power control.
 * The helper is built from a temp copy of Sources/ with the Bridge.swift hook applied, because
 * Bridge.swift is integrator-owned. Once the integrator adds the hook the patch is a no-op.
 */
const helperRoot = path.resolve(import.meta.dirname, '../../helpers/macos-swift')

const HOOK_ANCHOR =
  '    default:\n      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")'
const HOOK_BODY = `    default:
      if let result = audioDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if let result = displayDispatch(method: method, params: params, dryRun: dryRun) { return result }
      if method.hasPrefix("power.") {
        return powerDispatch(method: method, params: params, dryRun: dryRun, source: powerFixtureFromProcess())
      }
      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")`

const audioFixture = {
  volume: 40,
  muted: false,
  input_gain: 55,
  inputs: [
    { id: 'mic-builtin', name: 'MacBook Microphone' },
    { id: 'mic-usb', name: 'USB Microphone' },
  ],
  outputs: [
    { id: 'spk-builtin', name: 'MacBook Speakers' },
    { id: 'hp-usb', name: 'USB Headphones' },
  ],
  input_id: 'mic-builtin',
  output_id: 'spk-builtin',
}

const available = [
  { width: 1512, height: 982, refresh_hz: 120, rotation: 0 },
  { width: 1280, height: 800, refresh_hz: 60, rotation: 0 },
]

const displayFixture = {
  brightness: { builtin: 40, external: null },
  night_shift: { enabled: false, kelvin: 4500, schedule: 'off', schedule_start: null, schedule_end: null },
  modes: {
    builtin: { width: 1512, height: 982, refresh_hz: 120, rotation: 0, arrangement: 'extend', available },
    external: null,
  },
}

const powerFixture = {
  profile: 'balanced',
  privileged: false,
  percent: 72,
  source: 'battery',
  charging: false,
  minutes_remaining: 140,
  health: 'normal',
  cycles: 210,
  consumers: [{ name: 'Safari', watts: 4 }],
  cpu_percent: 22,
  per_core: [10, 30, 20],
  used_bytes: 8000,
  cached_bytes: 1000,
  free_bytes: 4000,
  read_bytes_per_sec: 100,
  write_bytes_per_sec: 50,
  gpu_percent: 3,
  anomalies: [{ name: 'Chrome', cpu_percent: 90, memory_bytes: 10 }],
}

let work: string
let binary: string
let fixtureCount = 0

function fixtureFile(value: unknown): string {
  fixtureCount += 1
  const file = path.join(work, `fixture-${fixtureCount}.json`)
  writeFileSync(file, JSON.stringify(value))
  return file
}

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t106-l1-'))
  const sources = path.join(work, 'Sources')
  mkdirSync(sources)
  for (const name of readdirSync(path.join(helperRoot, 'Sources'))) {
    if (name.endsWith('.swift')) cpSync(path.join(helperRoot, 'Sources', name), path.join(sources, name))
  }
  const bridge = path.join(sources, 'Bridge.swift')
  const original = readFileSync(bridge, 'utf8')
  if (!original.includes('audioDispatch(')) {
    if (!original.includes(HOOK_ANCHOR)) throw new Error('Bridge.swift dispatch default branch changed')
    writeFileSync(bridge, original.replace(HOOK_ANCHOR, HOOK_BODY))
  }
  binary = path.join(work, 'omnis-macos-helper')
  const files = readdirSync(sources).map((name) => path.join(sources, name))
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-o', binary, ...files], { cwd: work, stdio: 'pipe' })
  // The first exec of a freshly linked binary is slow; pay it here with a generous deadline.
  const warm = spawnHelper({ binary, cwd: work, timeoutMs: 60_000, env: { OMNIS_AUDIO_FIXTURE: fixtureFile(audioFixture) } })
  try {
    const result = await warm.call({ id: 'warm', method: 'audio.read_output' })
    if (!result.ok) throw new Error(`helper warm-up failed: ${JSON.stringify(result.error)}`)
  } finally {
    warm.close()
  }
}, 240_000)

afterAll(() => {
  closeLiveHelperSession()
  if (work) rmSync(work, { recursive: true, force: true })
})

afterEach(() => {
  closeLiveHelperSession()
  delete process.env.OMNIS_MACOS_HELPER
  delete process.env.OMNIS_AUDIO_FIXTURE
  delete process.env.OMNIS_DISPLAY_FIXTURE
  delete process.env.OMNIS_POWER_FIXTURE
})

async function withHelper(
  env: Record<string, string>,
  body: (call: (method: string, params?: Record<string, string>, dryRun?: boolean) => Promise<HelperToolResult>) => Promise<void>,
): Promise<void> {
  const session: HelperSession = spawnHelper({ binary, cwd: work, env })
  let n = 0
  try {
    await body((method, params, dryRun) => {
      n += 1
      return session.call({ id: `r${n}`, method, params, dry_run: dryRun })
    })
  } finally {
    session.close()
  }
}

const audio = (value: unknown = audioFixture) => ({ OMNIS_AUDIO_FIXTURE: fixtureFile(value) })
const display = (value: unknown = displayFixture) => ({ OMNIS_DISPLAY_FIXTURE: fixtureFile(value) })
const power = (value: unknown = powerFixture) => ({ OMNIS_POWER_FIXTURE: fixtureFile(value) })

function failureOf(result: HelperToolResult): { code: string; explanation: string } | undefined {
  return result.error
}

describe('T-106 L1 audio helper methods', () => {
  it('audio.read_output returns volume and muted', async () => {
    await withHelper(audio(), async (call) => {
      const result = await call('audio.read_output', {}, true)
      expect(result.ok).toBe(true)
      expect(result.after).toEqual({ volume: 40, muted: false })
    })
  })

  it('audio.write_output writes, dry_run does not, after is read back', async () => {
    await withHelper(audio(), async (call) => {
      const planned = await call('audio.write_output', { volume: '70', muted: 'true' }, true)
      expect(planned.ok).toBe(true)
      expect(planned.dry_run).toBe(true)
      expect(planned.after).toEqual({ volume: 70, muted: true })
      expect((await call('audio.read_output')).after).toEqual({ volume: 40, muted: false })
      const written = await call('audio.write_output', { volume: '70', muted: 'true' }, false)
      expect(written.before).toEqual({ volume: 40, muted: false })
      expect(written.after).toEqual({ volume: 70, muted: true })
      expect((await call('audio.read_output')).after).toEqual({ volume: 70, muted: true })
    })
  })

  it('audio.write_output rejects an out-of-range level and leaves state alone', async () => {
    await withHelper(audio(), async (call) => {
      const result = await call('audio.write_output', { volume: '101', muted: 'false' })
      expect(result.ok).toBe(false)
      expect(failureOf(result)?.code).toBe('E_UNSUPPORTED')
      expect((await call('audio.read_output')).after).toEqual({ volume: 40, muted: false })
    })
  })

  it('audio.list_devices returns devices and the active ids', async () => {
    await withHelper(audio(), async (call) => {
      const result = await call('audio.list_devices', {}, true)
      expect(result.ok).toBe(true)
      expect(result.after).toEqual({
        inputs: audioFixture.inputs,
        outputs: audioFixture.outputs,
        input_id: 'mic-builtin',
        output_id: 'spk-builtin',
      })
    })
  })

  it('audio.set_route switches, dry_run does not, unknown device fails', async () => {
    await withHelper(audio(), async (call) => {
      const planned = await call('audio.set_route', { role: 'output', device_id: 'hp-usb' }, true)
      expect(planned.ok).toBe(true)
      expect((planned.after as { output_id: string }).output_id).toBe('hp-usb')
      expect(((await call('audio.list_devices')).after as { output_id: string }).output_id).toBe('spk-builtin')
      const written = await call('audio.set_route', { role: 'output', device_id: 'hp-usb' })
      expect((written.after as { output_id: string }).output_id).toBe('hp-usb')
      const missing = await call('audio.set_route', { role: 'input', device_id: 'nope' })
      expect(missing.ok).toBe(false)
      expect(failureOf(missing)?.code).toBe('E_UNSUPPORTED')
      expect(((await call('audio.list_devices')).after as { input_id: string }).input_id).toBe('mic-builtin')
    })
  })

  it('audio.read_input_gain returns gain and device', async () => {
    await withHelper(audio(), async (call) => {
      const result = await call('audio.read_input_gain', {}, true)
      expect(result.after).toEqual({ gain: 55, device_id: 'mic-builtin' })
    })
  })

  it('audio.write_input_gain writes, dry_run does not, unknown device fails', async () => {
    await withHelper(audio(), async (call) => {
      const planned = await call('audio.write_input_gain', { gain: '20' }, true)
      expect(planned.after).toEqual({ gain: 20, device_id: 'mic-builtin' })
      expect((await call('audio.read_input_gain')).after).toEqual({ gain: 55, device_id: 'mic-builtin' })
      const written = await call('audio.write_input_gain', { gain: '20' })
      expect(written.before).toEqual({ gain: 55, device_id: 'mic-builtin' })
      expect(written.after).toEqual({ gain: 20, device_id: 'mic-builtin' })
      const missing = await call('audio.write_input_gain', { gain: '10', device_id: 'nope' })
      expect(missing.ok).toBe(false)
      expect((await call('audio.read_input_gain')).after).toEqual({ gain: 20, device_id: 'mic-builtin' })
    })
  })

  it('an unreadable audio fixture is E_UNSUPPORTED', async () => {
    await withHelper({ OMNIS_AUDIO_FIXTURE: path.join(work, 'missing.json') }, async (call) => {
      const result = await call('audio.read_output')
      expect(result.ok).toBe(false)
      expect(failureOf(result)?.code).toBe('E_UNSUPPORTED')
    })
  })
})

describe('T-106 L1 display helper methods', () => {
  const builtinMode = { target: 'builtin', width: 1512, height: 982, refresh_hz: 120, rotation: 0, arrangement: 'extend', available }

  it('display.brightness.read returns the built-in percent', async () => {
    await withHelper(display(), async (call) => {
      const result = await call('display.brightness.read', { target: 'builtin' }, true)
      expect(result.after).toEqual({ target: 'builtin', percent: 40 })
    })
  })

  it('display.brightness.set writes, dry_run does not, external without DDC fails', async () => {
    await withHelper(display(), async (call) => {
      const planned = await call('display.brightness.set', { target: 'builtin', percent: '70' }, true)
      expect(planned.after).toEqual({ target: 'builtin', percent: 70 })
      expect((await call('display.brightness.read', { target: 'builtin' })).after).toEqual({ target: 'builtin', percent: 40 })
      const written = await call('display.brightness.set', { target: 'builtin', percent: '70' })
      expect(written.before).toEqual({ target: 'builtin', percent: 40 })
      expect(written.after).toEqual({ target: 'builtin', percent: 70 })
      const ddc = await call('display.brightness.set', { target: 'external', percent: '20' })
      expect(ddc.ok).toBe(false)
      expect(failureOf(ddc)).toEqual({ code: 'E_UNSUPPORTED', explanation: 'DDC/CI is not supported by this external monitor or dock' })
    })
  })

  it('display.night_shift.read returns the state', async () => {
    await withHelper(display(), async (call) => {
      const result = await call('display.night_shift.read', {}, true)
      expect(result.after).toEqual(displayFixture.night_shift)
    })
  })

  it('display.night_shift.set writes, dry_run does not, schedule is validated', async () => {
    await withHelper(display(), async (call) => {
      const params = { enabled: 'true', schedule: 'custom', schedule_start: '22:00', schedule_end: '07:00' }
      const planned = await call('display.night_shift.set', params, true)
      expect(planned.ok).toBe(true)
      expect((await call('display.night_shift.read')).after).toEqual(displayFixture.night_shift)
      const written = await call('display.night_shift.set', { ...params, kelvin: '3500' })
      expect(written.after).toEqual({ enabled: true, kelvin: 3500, schedule: 'custom', schedule_start: '22:00', schedule_end: '07:00' })
      const bad = await call('display.night_shift.set', { schedule_start: '25:00' })
      expect(bad.ok).toBe(false)
    })
  })

  it('display.night_shift.set with Kelvin unavailable is E_UNSUPPORTED and writes nothing', async () => {
    const noKelvin = { ...displayFixture, night_shift: { ...displayFixture.night_shift, kelvin: null } }
    await withHelper(display(noKelvin), async (call) => {
      const result = await call('display.night_shift.set', { kelvin: '3000' })
      expect(result.ok).toBe(false)
      expect(failureOf(result)).toEqual({ code: 'E_UNSUPPORTED', explanation: 'Kelvin granularity is not exposed by CoreBrightness' })
      expect(((await call('display.night_shift.read')).after as { enabled: boolean }).enabled).toBe(false)
    })
  })

  it('display.mode.read returns the geometry and available modes', async () => {
    await withHelper(display(), async (call) => {
      const result = await call('display.mode.read', { target: 'builtin' }, true)
      expect(result.after).toEqual(builtinMode)
      const gone = await call('display.mode.read', { target: 'external' }, true)
      expect(gone.ok).toBe(false)
    })
  })

  const modeParams = { target: 'builtin', width: '1280', height: '800', refresh_hz: '60', rotation: '0', arrangement: 'extend' }

  it('display.mode.set writes, dry_run does not, an unavailable mode fails', async () => {
    await withHelper(display(), async (call) => {
      const planned = await call('display.mode.set', modeParams, true)
      expect(planned.ok).toBe(true)
      expect((await call('display.mode.read', { target: 'builtin' })).after).toEqual(builtinMode)
      const written = await call('display.mode.set', modeParams)
      expect(written.after).toMatchObject({ width: 1280, height: 800, refresh_hz: 60 })
      const bad = await call('display.mode.set', { ...modeParams, width: '999' })
      expect(bad.ok).toBe(false)
      expect(failureOf(bad)?.explanation).toBe('the requested resolution, refresh rate, or rotation is not available on this display')
      expect(((await call('display.mode.read', { target: 'builtin' })).after as { width: number }).width).toBe(1280)
    })
  })

  it('display.mode.revert restores the earlier geometry', async () => {
    await withHelper(display(), async (call) => {
      await call('display.mode.set', modeParams)
      const reverted = await call('display.mode.revert', {
        target: 'builtin',
        width: '1512',
        height: '982',
        refresh_hz: '120',
        rotation: '0',
        arrangement: 'extend',
      })
      expect(reverted.after).toEqual(builtinMode)
      const dry = await call('display.mode.revert', modeParams, true)
      expect(dry.dry_run).toBe(true)
      expect((await call('display.mode.read', { target: 'builtin' })).after).toEqual(builtinMode)
    })
  })
})

describe('T-106 L1 power helper methods', () => {
  it('power.battery returns the battery summary', async () => {
    await withHelper(power(), async (call) => {
      const result = await call('power.battery', {}, true)
      expect(result.ok).toBe(true)
      expect(result.after).toMatchObject({ percent: 72, source: 'battery', charging: false })
      const denied = await call('power.battery', { include_processes: 'true' }, true)
      expect(failureOf(denied)?.code).toBe('E_DENIED')
    })
  })

  it('power.resources returns the resource summary', async () => {
    await withHelper(power(), async (call) => {
      const result = await call('power.resources', {}, true)
      expect(result.ok).toBe(true)
      expect(result.after).toMatchObject({ cpu_percent: 22, per_core: [10, 30, 20] })
    })
  })

  it('power.profile reads, previews a change, and refuses High Performance', async () => {
    await withHelper(power(), async (call) => {
      expect((await call('power.profile', {}, true)).after).toEqual({ profile: 'balanced' })
      const planned = await call('power.profile', { profile: 'low_power' }, true)
      expect(planned.after).toEqual({ profile: 'low_power' })
      expect((await call('power.profile', {}, true)).after).toEqual({ profile: 'balanced' })
      const high = await call('power.profile', { profile: 'high_performance' })
      expect(failureOf(high)?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('power.transition previews, demands confirmation, and refuses hibernate (fixture never sleeps)', async () => {
    await withHelper(power(), async (call) => {
      const preview = await call('power.transition', { action: 'sleep' }, true)
      expect(preview.ok).toBe(true)
      expect(preview.after).toMatchObject({ action: 'sleep', mechanism: 'preview' })
      const unconfirmed = await call('power.transition', { action: 'restart' })
      expect(failureOf(unconfirmed)?.code).toBe('E_DENIED')
      const hibernate = await call('power.transition', { action: 'hibernate' })
      expect(failureOf(hibernate)?.code).toBe('E_UNSUPPORTED')
    })
  })
})

function tool(tools: readonly NativeOsTool[], id: string): NativeOsTool {
  const found = tools.find((item) => item.id === id)
  if (!found) throw new Error(`missing ${id}`)
  return found
}

const ctx = (dryRun: boolean, key?: string) => ({ dryRun, idempotencyKey: key, signal: undefined })

describe('T-106 L1 default binding to the live helper', () => {
  it('audio set_volume reaches the helper when OMNIS_MACOS_HELPER is set', async () => {
    process.env.OMNIS_MACOS_HELPER = binary
    process.env.OMNIS_AUDIO_FIXTURE = fixtureFile(audioFixture)
    const { register } = await import('./groups/audio.js')
    const tools: NativeOsTool[] = []
    register({ add: (item) => tools.push(item) })
    const volume = tool(tools, 'native.audio.set_volume')
    const preview = await volume.run({ action: 'set', level: 10 }, ctx(true))
    expect(preview).toMatchObject({ ok: true, dry_run: true, after: { volume: 10, muted: false } })
    const result = await volume.run({ action: 'set', level: 10 }, ctx(false, 'audio-l1'))
    expect(result).toMatchObject({ ok: true, before: { volume: 40 }, after: { volume: 10 } })
  })

  it('audio is E_UNSUPPORTED when OMNIS_MACOS_HELPER is unset', async () => {
    const tools = createAudioTools({ call: async () => { throw new Error('unused') } })
    expect(tools.length).toBeGreaterThan(0)
    const { register } = await import('./groups/audio.js')
    const registered: NativeOsTool[] = []
    register({ add: (item) => registered.push(item) })
    const result = await tool(registered, 'native.audio.set_volume').run({ action: 'set', level: 10 }, ctx(false, 'audio-unset'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the macOS helper binary is not configured' })
  })

  it('display brightness reaches the helper when OMNIS_MACOS_HELPER is set', async () => {
    process.env.OMNIS_MACOS_HELPER = binary
    process.env.OMNIS_DISPLAY_FIXTURE = fixtureFile(displayFixture)
    const brightness = tool(createDisplayTools(defaultDisplayHost()), 'native.display.set_brightness')
    const result = await brightness.run({ target: 'builtin', percent: 65 }, ctx(false, 'display-l1'))
    expect(result).toMatchObject({ ok: true, before: { percent: 40 }, after: { percent: 65 } })
    const ddc = await brightness.run({ target: 'external', percent: 20 }, ctx(false, 'display-ddc'))
    expect(ddc.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'DDC/CI is not supported by this external monitor or dock' })
  })

  it('display is E_UNSUPPORTED when OMNIS_MACOS_HELPER is unset', async () => {
    const brightness = tool(createDisplayTools(defaultDisplayHost()), 'native.display.set_brightness')
    const result = await brightness.run({ target: 'builtin', percent: 65 }, ctx(false, 'display-unset'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the macOS display helper is not configured' })
  })

  it('power battery and profile reach the helper when OMNIS_MACOS_HELPER is set', async () => {
    process.env.OMNIS_MACOS_HELPER = binary
    process.env.OMNIS_POWER_FIXTURE = fixtureFile(powerFixture)
    const tools = createPowerTools()
    const battery = await tool(tools, 'native.power.battery').run({}, ctx(false))
    expect(battery).toMatchObject({ ok: true, after: { percent: 72, source: 'battery' } })
    const resources = await tool(tools, 'native.diag.resources').run({}, ctx(false))
    expect(resources).toMatchObject({ ok: true, after: { cpu_percent: 22 } })
    const profile = await tool(tools, 'native.power.profile').run({ profile: 'low_power' }, ctx(true))
    expect(profile).toMatchObject({ ok: true, dry_run: true, before: { profile: 'balanced' }, after: { profile: 'low_power' } })
    const applied = await tool(tools, 'native.power.profile').run({ profile: 'low_power' }, ctx(false, 'power-l1'))
    expect(applied.ok).toBe(true)
    const transition = await tool(tools, 'native.power.transition').run({ action: 'sleep', confirmed: true }, ctx(false, 'power-sleep'))
    expect(transition).toMatchObject({ ok: true, after: { action: 'sleep', applied: true } })
  })

  it('power keeps its local command host when OMNIS_MACOS_HELPER is unset', async () => {
    const seen: string[] = []
    const run: CommandRunner = async (argv) => {
      seen.push(argv.join(' '))
      return { status: 1, stdout: '' }
    }
    const result = await defaultPowerHost(run).read()
    expect(result.ok).toBe(false)
    expect(seen.length).toBeGreaterThan(0)
  })
})
