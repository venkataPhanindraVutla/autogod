import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { closeLiveHelperSession } from './helper-session.js'
import { PER_APP_AUDIO_EXPLANATION } from './groups/audio.js'
import { createNativeOsRegistry, type NativeOsTool, type NativeOsToolResult } from './registry.js'
import { buildHelperBinary } from './test-helper-binary.js'

/**
 * T-405 contract suite: the same server-level cases (tools from the real registry, the real
 * live-session wiring) against each helper this OS can run:
 *   - the Swift helper (macOS),
 *   - `omnis-native-helper` built for Linux (the Linux container sets OMNIS_LINUX_HELPER_BIN),
 *   - fake helpers (any Unix) that list limited capabilities, or none (the Swift convention).
 * Real helpers serve fixtures through OMNIS_<GROUP>_FIXTURE: no device, display, network or
 * power control is touched.
 */

const isDarwin = process.platform === 'darwin'
const isLinux = process.platform === 'linux'
const linuxBinary = process.env.OMNIS_LINUX_HELPER_BIN
const OS_NAME = isDarwin ? 'macOS' : isLinux ? 'Linux' : 'Windows'

let work: string
let counter = 0
let swiftBinary = ''

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t405-'))
  if (isDarwin) swiftBinary = await buildHelperBinary()
}, 240_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

const FIXTURE_VARS = [
  'OMNIS_AUDIO_FIXTURE',
  'OMNIS_DISPLAY_FIXTURE',
  'OMNIS_POWER_FIXTURE',
  'OMNIS_CONNECTIVITY_FIXTURE',
  'OMNIS_UTILITIES_FIXTURE',
]

afterEach(() => {
  closeLiveHelperSession()
  delete process.env.OMNIS_NATIVE_HELPER
  delete process.env.OMNIS_MACOS_HELPER
  for (const name of FIXTURE_VARS) delete process.env[name]
})

function fixtureFile(value: unknown): string {
  counter += 1
  const file = path.join(work, `fixture-${counter}.json`)
  writeFileSync(file, JSON.stringify(value))
  return file
}

/** Points the server's live session at `binary` with the given fixtures; returns the registry's tools. */
function serverFor(binary: string, fixtures: Partial<Record<(typeof FIXTURE_VARS)[number], unknown>> = {}): NativeOsTool[] {
  process.env.OMNIS_NATIVE_HELPER = binary
  for (const [name, value] of Object.entries(fixtures)) process.env[name] = fixtureFile(value)
  return [...createNativeOsRegistry().tools]
}

function tool(tools: readonly NativeOsTool[], id: string): NativeOsTool {
  const found = tools.find((item) => item.id === id)
  if (!found) throw new Error(`missing ${id}`)
  return found
}

let keySeq = 0
const live = (key = true) => ({ dryRun: false, idempotencyKey: key ? `t405-${(keySeq += 1)}` : undefined, signal: undefined })
const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }

const audioFixture = {
  volume: 40,
  muted: false,
  input_gain: 55,
  inputs: [{ id: 'mic-builtin', name: 'Microphone' }],
  outputs: [{ id: 'spk-builtin', name: 'Speakers' }],
  input_id: 'mic-builtin',
  output_id: 'spk-builtin',
  apps: [{ id: '7', name: 'Player', pid: 4242, volume: 90, muted: false }],
}

const displayFixture = {
  brightness: { builtin: 40, external: null },
  night_shift: { enabled: false, kelvin: 4500, schedule: 'off', schedule_start: null, schedule_end: null },
  modes: { builtin: null, external: null },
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
  gpu_percent: null,
  anomalies: [{ name: 'Chrome', cpu_percent: 90, memory_bytes: 10 }],
}

const connectivityFixture = {
  wifi: { power: 'on', ssid: 'Home', ip: null, gateway: null, subnet: null, networks: [] },
  bluetooth: { power: 'on', devices: [] },
  input: { scroll: 'natural', pointer_acceleration: 1, tracking_speed: 1, double_click_threshold_ms: 500, backlight_supported: false },
  volumes: [
    { label: 'Backup', mounted: true, blockers: [] },
    { label: 'Busy Disk', mounted: true, blockers: [{ pid: 412, name: 'Preview' }] },
    { label: 'Spare', mounted: false, blockers: [] },
  ],
}

function describeReal(name: string, binary: () => string, os: 'darwin' | 'linux', enabled: boolean): void {
  describe.skipIf(!enabled)(`T-405 contract: ${name}`, () => {
    it('audio output volume changes and reads back', async () => {
      const tools = serverFor(binary(), { OMNIS_AUDIO_FIXTURE: audioFixture })
      const result = await tool(tools, 'native.audio.set_volume').run({ action: 'set', level: 10 }, live())
      expect(result).toMatchObject({ ok: true, before: { volume: 40 }, after: { volume: 10 } })
    })

    it('built-in display brightness changes and reads back', async () => {
      const tools = serverFor(binary(), { OMNIS_DISPLAY_FIXTURE: displayFixture })
      const result = await tool(tools, 'native.display.set_brightness').run({ target: 'builtin', percent: 65 }, live())
      expect(result).toMatchObject({ ok: true, before: { percent: 40 }, after: { percent: 65 } })
    })

    it('power battery, resources and a profile preview come from the helper', async () => {
      const tools = serverFor(binary(), { OMNIS_POWER_FIXTURE: powerFixture })
      expect(await tool(tools, 'native.power.battery').run({}, live(false))).toMatchObject({
        ok: true,
        after: { percent: 72, source: 'battery' },
      })
      expect(await tool(tools, 'native.diag.resources').run({}, live(false))).toMatchObject({ ok: true, after: { cpu_percent: 22 } })
      expect(await tool(tools, 'native.power.profile').run({ profile: 'low_power' }, dry)).toMatchObject({
        ok: true,
        before: { profile: 'balanced' },
        after: { profile: 'low_power' },
      })
    })

    it('storage lists mounted volumes, refuses a blocked eject and ejects a free one', async () => {
      const tools = serverFor(binary(), { OMNIS_CONNECTIVITY_FIXTURE: connectivityFixture })
      const eject = tool(tools, 'native.storage.eject')
      const listed = await eject.run({ action: 'list' }, dry)
      expect(listed.ok).toBe(true)
      const volumes = (listed.after as { volumes: { label: string; mount: string | null }[] }).volumes
      expect(volumes.map((volume) => volume.label)).toEqual(['Backup', 'Busy Disk'])
      // Mount points are the helper's, never invented: macOS has a fixed /Volumes, Linux reports none in a fixture.
      expect(volumes[0]?.mount).toBe(os === 'darwin' ? '/Volumes/Backup' : null)
      const blocked = await eject.run({ action: 'eject', volume: 'Busy Disk' }, live())
      expect(blocked.error).toEqual({ code: 'E_DENIED', explanation: 'open files are blocking eject' })
      const ejected = await eject.run({ action: 'eject', volume: 'Backup' }, live())
      expect(ejected).toMatchObject({ ok: true, after: { volume: 'Backup', ejected: true } })
    })

    it('virtual desktops report the documented limit without reaching the helper', async () => {
      const tools = serverFor(binary())
      const result = await tool(tools, 'native.space.list').run({}, dry)
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_UNSUPPORTED')
    })

    if (os === 'darwin') {
      it('macOS: per-app volume and High Performance stay E_UNSUPPORTED', async () => {
        const tools = serverFor(binary(), { OMNIS_AUDIO_FIXTURE: audioFixture, OMNIS_POWER_FIXTURE: powerFixture })
        const app = await tool(tools, 'native.audio.app_volume').run({ app: 'Player', action: 'set', level: 30 }, live())
        expect(app.error).toEqual({ code: 'E_UNSUPPORTED', explanation: PER_APP_AUDIO_EXPLANATION })
        const profile = await tool(tools, 'native.power.profile').run({ profile: 'high_performance' }, dry)
        expect(profile.error?.code).toBe('E_UNSUPPORTED')
      })
    } else {
      it('Linux: per-app volume lists and sets through audio.apps.*', async () => {
        const tools = serverFor(binary(), { OMNIS_AUDIO_FIXTURE: audioFixture })
        const appVolume = tool(tools, 'native.audio.app_volume')
        const listed = await appVolume.run({ app: 'player', action: 'list' }, dry)
        expect(listed).toMatchObject({ ok: true, after: { apps: [{ id: '7', name: 'Player', volume: 90 }] } })
        const set = await appVolume.run({ app: 'Player', action: 'set', level: 30 }, live())
        expect(set).toMatchObject({ ok: true, after: [{ id: '7', volume: 30 }] })
        const muted = await appVolume.run({ app: 'Player', action: 'mute' }, live())
        expect(muted.error?.code).toBe('E_UNSUPPORTED')
      })

      it('Linux: High Performance is a profile', async () => {
        const tools = serverFor(binary(), { OMNIS_POWER_FIXTURE: powerFixture })
        const result = await tool(tools, 'native.power.profile').run({ profile: 'high_performance' }, dry)
        expect(result).toMatchObject({ ok: true, before: { profile: 'balanced' }, after: { profile: 'high_performance' } })
      })

      it('Linux: a desktop without a battery still reads resources, and the battery is E_UNSUPPORTED', async () => {
        // No power fixture: the live helper reads /proc, finds no battery service and no profile service.
        const tools = serverFor(binary())
        const resources = await tool(tools, 'native.diag.resources').run({}, live(false))
        expect(resources.ok, JSON.stringify(resources)).toBe(true)
        expect((resources.after as { memory: { used_bytes: number } }).memory.used_bytes).toBeGreaterThan(0)
        const battery = await tool(tools, 'native.power.battery').run({}, live(false))
        expect(battery.error?.code).toBe('E_UNSUPPORTED')
        expect(battery.error?.explanation).toMatch(/battery|not available/i)
      })

      it('Linux: calendar returns the helper reason unchanged', async () => {
        const tools = serverFor(binary(), { OMNIS_UTILITIES_FIXTURE: { pasteboard: { text: 'hello' }, focus: { enabled: false } } })
        const result = await tool(tools, 'util.calendar.run').run(
          { action: 'query', store: 'event', start: '2030-01-01T00:00:00Z', end: '2030-02-01T00:00:00Z' },
          dry,
        )
        expect(result.error?.code).toBe('E_UNSUPPORTED')
        expect(result.error?.explanation).toMatch(/no system calendar store/)
      })
    }
  })
}

describeReal('Swift helper (macOS)', () => swiftBinary, 'darwin', isDarwin)
describeReal('Linux helper binary (container, fixtures)', () => linuxBinary ?? '', 'linux', isLinux && Boolean(linuxBinary))

// ---------------------------------------------------------------- fake helpers (capabilities)

interface FakeOptions {
  /** `helper.capabilities` answer: a list, or `legacy` for the Swift convention ("does not implement"). */
  capabilities: string[] | 'legacy'
}

/** A Unix-only stand-in for a helper. Logs every method it receives to `<script>.log`. */
function fakeHelper(options: FakeOptions): { binary: string; calls(): string[] } {
  counter += 1
  const binary = path.join(work, `fake-helper-${counter}`)
  const log = `${binary}.log`
  writeFileSync(log, '')
  const source = `#!${process.execPath}
const fs = require('node:fs')
const readline = require('node:readline')
const capabilities = ${JSON.stringify(options.capabilities)}
const state = { volume: 40, muted: false }
const ok = (before, after, dry) => ({ ok: true, dry_run: dry, before, after, undo_handle: null, undo_unavailable_reason: 'fake' })
const fail = (code, explanation, dry) => ({ ok: false, dry_run: dry, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'fake', error: { code, explanation } })
function handle(request) {
  const dry = request.dry_run === true
  switch (request.method) {
    case 'helper.capabilities':
      if (capabilities === 'legacy') return fail('E_UNSUPPORTED', 'the helper does not implement that method', dry)
      return ok(null, { methods: [...capabilities, 'helper.capabilities'].sort() }, dry)
    case 'audio.read_output':
      return ok({ ...state }, { ...state }, dry)
    case 'audio.write_output': {
      const before = { ...state }
      if (request.params.volume !== undefined) state.volume = Number(request.params.volume)
      if (request.params.muted !== undefined) state.muted = request.params.muted === 'true'
      return ok(before, { ...state }, dry)
    }
    case 'power.resources':
      return ok(null, { cpu_percent: 5, per_core: [5], memory: { used_bytes: 10, cached_bytes: 2, free_bytes: 3 }, disk: { read_bytes_per_sec: 1, write_bytes_per_sec: 1 }, gpu_percent: null, anomalies: [] }, dry)
    case 'power.profile':
      return ok({ profile: 'balanced' }, { profile: 'balanced' }, dry)
    default:
      return fail('E_UNSUPPORTED', 'the helper does not implement that method', dry)
  }
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const request = JSON.parse(line)
  fs.appendFileSync(${JSON.stringify(log)}, request.method + '\\n')
  process.stdout.write(JSON.stringify({ id: request.id, result: handle(request) }) + '\\n')
})
`
  writeFileSync(binary, source)
  chmodSync(binary, 0o755)
  return {
    binary,
    calls: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []),
  }
}

const result = (value: NativeOsToolResult) => value

describe.skipIf(process.platform === 'win32')('T-405 contract: fake helper with limited capabilities', () => {
  it('listed methods work, an unlisted method is E_UNSUPPORTED with an OS reason and never reaches the helper', async () => {
    const fake = fakeHelper({ capabilities: ['audio.read_output', 'audio.write_output', 'power.resources', 'power.profile'] })
    const tools = serverFor(fake.binary)

    const volume = result(await tool(tools, 'native.audio.set_volume').run({ action: 'set', level: 10 }, live()))
    expect(volume).toMatchObject({ ok: true, before: { volume: 40 }, after: { volume: 10 } })

    const brightness = result(await tool(tools, 'native.display.set_brightness').run({ target: 'builtin', percent: 65 }, live()))
    expect(brightness.ok).toBe(false)
    expect(brightness.error?.code).toBe('E_UNSUPPORTED')
    expect(brightness.error?.explanation).toBe(`this display feature is not available on ${OS_NAME}`)

    expect(fake.calls().some((method) => method.startsWith('display.'))).toBe(false)
  })

  it('asks helper.capabilities once per binary, however many calls follow', async () => {
    const fake = fakeHelper({ capabilities: ['audio.read_output', 'audio.write_output'] })
    const tools = serverFor(fake.binary)
    const volume = tool(tools, 'native.audio.set_volume')
    await volume.run({ action: 'set', level: 11 }, live())
    await volume.run({ action: 'set', level: 12 }, live())
    expect(fake.calls().filter((method) => method === 'helper.capabilities')).toHaveLength(1)
  })

  it('a helper without battery in its list still serves resources; the battery is E_UNSUPPORTED', async () => {
    const fake = fakeHelper({ capabilities: ['power.resources', 'power.profile'] })
    const tools = serverFor(fake.binary)
    const resources = await tool(tools, 'native.diag.resources').run({}, live(false))
    expect(resources).toMatchObject({ ok: true, after: { cpu_percent: 5 } })
    const battery = await tool(tools, 'native.power.battery').run({}, live(false))
    expect(battery.error).toEqual({ code: 'E_UNSUPPORTED', explanation: `power.battery is not available on ${OS_NAME}` })
    expect(fake.calls()).not.toContain('power.battery')
  })

  it('per-app volume is E_UNSUPPORTED (OS reason) when the helper does not list audio.apps.*', async () => {
    const fake = fakeHelper({ capabilities: ['audio.read_output'] })
    const tools = serverFor(fake.binary)
    const result = await tool(tools, 'native.audio.app_volume').run({ app: 'Player', action: 'set', level: 30 }, live())
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls().some((method) => method.startsWith('audio.apps.'))).toBe(false)
  })
})

describe.skipIf(process.platform === 'win32')('T-405 contract: fake helper without helper.capabilities (Swift convention)', () => {
  it('an "unknown method" reply means every method is allowed through', async () => {
    const fake = fakeHelper({ capabilities: 'legacy' })
    const tools = serverFor(fake.binary)
    const volume = await tool(tools, 'native.audio.set_volume').run({ action: 'set', level: 10 }, live())
    expect(volume).toMatchObject({ ok: true, after: { volume: 10 } })
    // Not gated: the call reaches the helper, which answers for itself.
    const brightness = await tool(tools, 'native.display.set_brightness').run({ target: 'builtin', percent: 65 }, live())
    expect(brightness.ok).toBe(false)
    expect(fake.calls().some((method) => method.startsWith('display.'))).toBe(true)
  })
})
