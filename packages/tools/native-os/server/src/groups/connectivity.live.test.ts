import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnHelper, type HelperSession, type HelperToolResult } from '../bridge.js'
import { CONNECTIVITY_HELPER_METHODS, createConnectivityTools } from './connectivity.js'

/**
 * T-106 L2. Drives the real compiled helper through OMNIS_CONNECTIVITY_FIXTURE. No radio, network,
 * disk, or user default is touched: the helper reads and writes only the fixture file.
 * Bridge.swift is integrator-owned, so the test compiles a copy with the one-line hook inserted.
 */

const helperRoot = path.resolve(import.meta.dirname, '../../../helpers/macos-swift')
const HOOK = '    if let handled = connectivityDispatch(method: method, params: params, dryRun: dryRun) { return handled }\n'
const SECRET = 'office-psk-should-not-leak-9921'

const baseFixture = () => ({
  wifi: {
    power: 'on',
    ssid: 'Home',
    ip: '192.168.1.20',
    gateway: '192.168.1.1',
    subnet: '255.255.255.0',
    networks: [
      { ssid: 'Home', rssi: -48, security: 'wpa2', psk: 'home-pass' },
      { ssid: 'Office', rssi: -60, security: 'wpa3', psk: SECRET, ip: '10.0.0.7', gateway: '10.0.0.1' },
    ],
  },
  bluetooth: {
    power: 'on',
    devices: [
      { name: 'Keys', address: 'aa:bb:cc:dd:ee:01', paired: true, connected: true, battery_percent: 80 },
      { name: 'Mouse', address: 'aa:bb:cc:dd:ee:02', paired: true, connected: false, battery_percent: null },
    ],
  },
  input: {
    scroll: 'natural',
    pointer_acceleration: 1.0,
    tracking_speed: 1.5,
    double_click_threshold_ms: 500,
    backlight_supported: false,
  },
  volumes: [
    { label: 'Backup', mounted: true, blockers: [] },
    { label: 'Busy Disk', mounted: true, blockers: [{ pid: 412, name: 'Preview' }] },
    { label: 'Spare', mounted: false, blockers: [] },
  ],
})

let work: string
let binary: string
let counter = 0

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t106-l2-'))
  binary = path.join(work, 'helper')
  const bridge = readFileSync(path.join(helperRoot, 'Sources/Bridge.swift'), 'utf8')
  const anchor = '    switch method {\n    case "permissions.probe":'
  if (!bridge.includes(anchor)) throw new Error('Bridge.swift dispatch anchor moved')
  const patched = path.join(work, 'Bridge.swift')
  writeFileSync(patched, bridge.replace(anchor, HOOK + anchor))
  const sources = ['JSON.swift', 'Permissions.swift', 'Main.swift', 'Connectivity.swift'].map((name) =>
    path.join(helperRoot, 'Sources', name),
  )
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-o', binary, patched, ...sources], { cwd: helperRoot, stdio: 'pipe' })
}, 180_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

function fixtureFile(mutate?: (value: ReturnType<typeof baseFixture>) => void): string {
  const value = baseFixture()
  mutate?.(value)
  counter += 1
  const file = path.join(work, `fixture-${counter}.json`)
  writeFileSync(file, JSON.stringify(value))
  return file
}

function state(file: string): ReturnType<typeof baseFixture> {
  return JSON.parse(readFileSync(file, 'utf8')) as ReturnType<typeof baseFixture>
}

async function withHelper(file: string, body: (session: HelperSession) => Promise<void>): Promise<void> {
  const session = spawnHelper({ binary, cwd: work, env: { OMNIS_CONNECTIVITY_FIXTURE: file }, timeoutMs: 30_000 })
  try {
    await body(session)
  } finally {
    session.close()
  }
}

let seq = 0
function call(
  session: HelperSession,
  method: string,
  params?: Record<string, string>,
  dryRun = false,
): Promise<HelperToolResult> {
  seq += 1
  return session.call({ id: `t${seq}`, method, ...(params ? { params } : {}), dry_run: dryRun })
}

const M = CONNECTIVITY_HELPER_METHODS

describe('T-106 L2 connectivity helper (fixture)', () => {
  it('every connectivity method name is served', async () => {
    const calls: [string, Record<string, string> | undefined][] = [
      [M.wifiStatus, undefined],
      [M.wifiScan, undefined],
      [M.wifiPower, { enabled: 'true' }],
      [M.wifiConnect, { ssid: 'Home', password: 'home-pass' }],
      [M.wifiDisconnect, undefined],
      [M.btStatus, undefined],
      [M.btPower, { enabled: 'true' }],
      [M.btScan, undefined],
      [M.btConnect, { address: 'aa:bb:cc:dd:ee:02' }],
      [M.btDisconnect, { address: 'aa:bb:cc:dd:ee:02' }],
      [M.btBattery, { address: 'aa:bb:cc:dd:ee:01' }],
      [M.radiosRead, undefined],
      [M.radiosSet, { wifi: 'on', bluetooth: 'on' }],
      [M.inputRead, undefined],
      [M.inputWrite, { scroll: 'standard' }],
      [M.volumes, undefined],
      [M.blockers, { label: 'Backup' }],
      [M.eject, { label: 'Backup' }],
      [M.mount, { label: 'Spare' }],
    ]
    expect(new Set(calls.map(([name]) => name))).toEqual(new Set(Object.values(M)))
    await withHelper(fixtureFile(), async (session) => {
      for (const [method, params] of calls) {
        const result = await call(session, method, params)
        expect(result.error, method).toBeUndefined()
        expect(result.ok, method).toBe(true)
      }
    })
  })

  it('reads match the contract shapes', async () => {
    await withHelper(fixtureFile(), async (session) => {
      expect((await call(session, M.wifiStatus)).after).toEqual({
        power: 'on', ssid: 'Home', ip: '192.168.1.20', gateway: '192.168.1.1', subnet: '255.255.255.0',
      })
      const scan = (await call(session, M.wifiScan)).after as { networks: Record<string, unknown>[] }
      expect(scan.networks).toEqual([
        { ssid: 'Home', rssi: -48, security: 'wpa2' },
        { ssid: 'Office', rssi: -60, security: 'wpa3' },
      ])
      expect(JSON.stringify(scan)).not.toContain(SECRET)
      expect(((await call(session, M.btStatus)).after as { devices: unknown[] }).devices).toHaveLength(2)
      expect((await call(session, M.btBattery, { address: 'AA:BB:CC:DD:EE:01' })).after).toEqual({ battery_percent: 80 })
      expect((await call(session, M.radiosRead)).after).toEqual({ wifi: 'on', bluetooth: 'on' })
      const input = (await call(session, M.inputRead)).after as Record<string, unknown>
      expect(input).toMatchObject({
        scroll: 'natural', pointer_acceleration: 1, tracking_speed: 1.5,
        double_click_threshold_ms: 500, backlight_supported: false, keyboard_backlight: null,
      })
      expect((await call(session, M.volumes)).after).toEqual({
        volumes: [{ label: 'Backup' }, { label: 'Busy Disk' }],
      })
      expect((await call(session, M.blockers, { label: 'Busy Disk' })).after).toEqual({
        blockers: [{ pid: 412, name: 'Preview' }],
      })
    })
  })

  it('writes change the fixture and report a read-back as after', async () => {
    const file = fixtureFile()
    await withHelper(file, async (session) => {
      const off = await call(session, M.wifiPower, { enabled: 'false' })
      expect(off.after).toMatchObject({ power: 'off', ssid: null })
      expect(state(file).wifi.power).toBe('off')
      await call(session, M.wifiPower, { enabled: 'true' })
      const joined = await call(session, M.wifiConnect, { ssid: 'Office', password: SECRET })
      expect(joined.after).toMatchObject({ power: 'on', ssid: 'Office', ip: '10.0.0.7' })
      expect(JSON.stringify(joined)).not.toContain(SECRET)
      expect(readFileSync(file, 'utf8')).toContain('"ssid":"Office"')
      const left = await call(session, M.wifiDisconnect)
      expect(left.after).toMatchObject({ ssid: null, ip: null })

      const btOff = await call(session, M.btPower, { enabled: 'false' })
      expect(btOff.after).toMatchObject({ power: 'off' })
      await call(session, M.btPower, { enabled: 'true' })
      const connected = await call(session, M.btConnect, { address: 'aa:bb:cc:dd:ee:02' })
      expect((connected.after as { devices: { address: string; connected: boolean }[] }).devices[1]?.connected).toBe(true)
      const dropped = await call(session, M.btDisconnect, { address: 'aa:bb:cc:dd:ee:02' })
      expect((dropped.after as { devices: { connected: boolean }[] }).devices[1]?.connected).toBe(false)

      const radios = await call(session, M.radiosSet, { wifi: 'off', bluetooth: 'off' })
      expect(radios.after).toEqual({ wifi: 'off', bluetooth: 'off' })

      const input = await call(session, M.inputWrite, {
        scroll: 'standard', pointer_acceleration: '2.25', tracking_speed: '0.5', double_click_threshold_ms: '350', key_repeat: '2',
      })
      expect(input.after).toMatchObject({
        scroll: 'standard', pointer_acceleration: 2.25, tracking_speed: 0.5, double_click_threshold_ms: 350, key_repeat: 2,
      })

      const ejected = await call(session, M.eject, { label: 'Backup' })
      expect(ejected.after).toEqual({ volumes: [{ label: 'Busy Disk' }] })
      const mounted = await call(session, M.mount, { label: 'Spare' })
      expect(mounted.after).toEqual({ volumes: [{ label: 'Busy Disk' }, { label: 'Spare' }] })
    })
  })

  it('dry_run leaves the fixture byte for byte unchanged for every write', async () => {
    const file = fixtureFile()
    const before = readFileSync(file, 'utf8')
    const writes: [string, Record<string, string>][] = [
      [M.wifiPower, { enabled: 'false' }],
      [M.wifiConnect, { ssid: 'Office', password: SECRET }],
      [M.wifiDisconnect, {}],
      [M.btPower, { enabled: 'false' }],
      [M.btConnect, { address: 'aa:bb:cc:dd:ee:02' }],
      [M.btDisconnect, { address: 'aa:bb:cc:dd:ee:01' }],
      [M.radiosSet, { wifi: 'off', bluetooth: 'off' }],
      [M.inputWrite, { scroll: 'standard', tracking_speed: '0.5' }],
      [M.eject, { label: 'Backup' }],
      [M.mount, { label: 'Spare' }],
    ]
    await withHelper(file, async (session) => {
      for (const [method, params] of writes) {
        const result = await call(session, method, params, true)
        expect(result.ok, method).toBe(true)
        expect(result.dry_run, method).toBe(true)
        expect(JSON.stringify(result), method).not.toContain(SECRET)
      }
    })
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('failure paths return typed errors without changing state or echoing the password', async () => {
    const file = fixtureFile()
    await withHelper(file, async (session) => {
      const wrong = await call(session, M.wifiConnect, { ssid: 'Office', password: 'wrong-pass-value' })
      expect(wrong.error?.code).toBe('E_DENIED')
      expect(JSON.stringify(wrong)).not.toContain('wrong-pass-value')
      expect(JSON.stringify(wrong)).not.toContain(SECRET)
      const missing = await call(session, M.wifiConnect, { ssid: 'Nowhere', password: SECRET })
      expect(missing.error?.code).toBe('E_UNSUPPORTED')
      expect(JSON.stringify(missing)).not.toContain(SECRET)
      expect((await call(session, M.wifiConnect, { ssid: 'Home' })).error?.code).toBe('E_UNSUPPORTED')
      expect((await call(session, M.wifiPower, { enabled: 'maybe' })).error?.explanation).toBe('arguments do not match the schema')
      expect((await call(session, M.btConnect, { address: 'not-a-mac' })).error?.code).toBe('E_UNSUPPORTED')
      expect((await call(session, M.btConnect, { address: 'aa:bb:cc:dd:ee:99' })).error?.explanation).toBe('no paired device matches')
      expect((await call(session, M.inputWrite, { keyboard_backlight: '40', scroll: 'standard' })).error?.code).toBe('E_UNSUPPORTED')
      expect((await call(session, M.inputWrite, { pointer_acceleration: '9' })).error?.code).toBe('E_UNSUPPORTED')
      expect((await call(session, M.eject, { label: '../etc' })).error?.code).toBe('E_UNSUPPORTED')
      expect((await call(session, M.blockers, { label: 'Missing' })).error?.code).toBe('E_UNSUPPORTED')
      const busy = await call(session, M.eject, { label: 'Busy Disk' })
      expect(busy.error?.code).toBe('E_DENIED')
      expect(state(file).volumes[1]?.mounted).toBe(true)
      expect((await call(session, 'net.nothing.here')).error?.explanation).toBe('the helper does not implement that method')
      await call(session, M.wifiPower, { enabled: 'false' })
      expect((await call(session, M.wifiScan)).error?.code).toBe('E_DENIED')
      expect((await call(session, M.wifiConnect, { ssid: 'Home', password: 'home-pass' })).error?.code).toBe('E_DENIED')
      await call(session, M.btPower, { enabled: 'false' })
      expect((await call(session, M.btConnect, { address: 'aa:bb:cc:dd:ee:02' })).error?.code).toBe('E_DENIED')
    })
  })

  it('an unreadable fixture is E_UNSUPPORTED', async () => {
    await withHelper(path.join(work, 'absent.json'), async (session) => {
      const result = await call(session, M.wifiStatus)
      expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'connectivity fixture could not be read' })
    })
  })

  it('the tools reach the helper through the default session and stay E_UNSUPPORTED when it is unset', async () => {
    const previous = { helper: process.env.OMNIS_MACOS_HELPER, fixture: process.env.OMNIS_CONNECTIVITY_FIXTURE }
    const tools = createConnectivityTools()
    try {
      delete process.env.OMNIS_MACOS_HELPER
      const unset = await tools.wifi.run({ action: 'status' }, { dryRun: false, idempotencyKey: 'k', signal: undefined })
      expect(unset.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the helper cannot perform that operation' })

      process.env.OMNIS_MACOS_HELPER = binary
      process.env.OMNIS_CONNECTIVITY_FIXTURE = fixtureFile()
      const status = await tools.wifi.run({ action: 'status' }, { dryRun: false, idempotencyKey: 'k', signal: undefined })
      expect(status.ok).toBe(true)
      expect(status.after).toMatchObject({ power: 'on', ssid: 'Home' })
    } finally {
      if (previous.helper === undefined) delete process.env.OMNIS_MACOS_HELPER
      else process.env.OMNIS_MACOS_HELPER = previous.helper
      if (previous.fixture === undefined) delete process.env.OMNIS_CONNECTIVITY_FIXTURE
      else process.env.OMNIS_CONNECTIVITY_FIXTURE = previous.fixture
    }
  })
})
