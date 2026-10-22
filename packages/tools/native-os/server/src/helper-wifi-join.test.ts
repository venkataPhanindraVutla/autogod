import { readFileSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

import { spawn } from 'node:child_process'
import { spawnHelper, type HelperSession } from './bridge.js'
import { buildHelperBinary } from './test-helper-binary.js'

// These suites compile or drive the Swift helper, which only exists on macOS (ADR-0010 §10).
const notDarwin = process.platform !== 'darwin'

/**
 * T-107: the Wi-Fi password never reaches a command line. The real compiled helper runs its live
 * Wi-Fi code with OMNIS_CONNECTIVITY_FIXTURE carrying `spawn_log` and `commands`: every command the
 * helper would spawn is recorded as an argv line and answered from canned text, nothing is executed,
 * and the CoreWLAN join is simulated against `wifi.networks`. No radio, network or process is touched.
 */
const SECRET = 'office-psk-should-not-leak-9921'
const WRONG = 'wrong-psk-should-not-leak-4417'

let work: string
let binary: string
let counter = 0

beforeAll(async () => {
  if (notDarwin) return
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t107-'))
  binary = await buildHelperBinary()
}, 180_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

function setup(): { file: string; log: string } {
  counter += 1
  const file = path.join(work, `fixture-${counter}.json`)
  const log = path.join(work, `spawn-${counter}.log`)
  writeFileSync(
    file,
    JSON.stringify({
      spawn_log: log,
      commands: {
        '/usr/sbin/networksetup -listallhardwareports': 'Hardware Port: Wi-Fi\nDevice: en0\n',
        '/usr/sbin/networksetup -getairportpower en0': 'Wi-Fi Power (en0): On\n',
        '/usr/sbin/networksetup -getairportnetwork en0': 'Current Wi-Fi Network: Home\n',
        '/usr/sbin/networksetup -getinfo Wi-Fi': 'IP address: 192.168.1.20\nSubnet mask: 255.255.255.0\nRouter: 192.168.1.1\n',
      },
      wifi: {
        power: 'on',
        ssid: 'Home',
        networks: [
          { ssid: 'Home', rssi: -48, security: 'wpa2', psk: 'home-pass' },
          { ssid: 'Office', rssi: -60, security: 'wpa3', psk: SECRET },
        ],
      },
    }),
  )
  return { file, log }
}

async function withHelper(file: string, body: (session: HelperSession) => Promise<void>): Promise<void> {
  const session = spawnHelper({ binary, cwd: work, env: { OMNIS_CONNECTIVITY_FIXTURE: file }, timeoutMs: 30_000 })
  try {
    await body(session)
  } finally {
    session.close()
  }
}

const logged = (log: string): string[][] =>
  existsSync(log)
    ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as string[])
    : []

describe.skipIf(notDarwin)('T-107 Wi-Fi join keeps the password off every command line', () => {
  it('a join records spawned commands, none carries the password, and the join still succeeds', async () => {
    const { file, log } = setup()
    await withHelper(file, async (session) => {
      const result = await session.call({ id: 'j1', method: 'net.wifi.connect', params: { ssid: 'Office', password: SECRET } })
      expect(result.ok, JSON.stringify(result.error)).toBe(true)
      expect(JSON.stringify(result)).not.toContain(SECRET)
    })
    const argvs = logged(log)
    expect(argvs.length).toBeGreaterThan(0)
    expect(argvs.some((argv) => argv[0] === '/usr/sbin/networksetup')).toBe(true)
    for (const argv of argvs) expect(argv.join(' ')).not.toContain(SECRET)
    expect(readFileSync(log, 'utf8')).not.toContain(SECRET)
    expect(argvs.flat()).not.toContain('-setairportnetwork')
    // The simulated CoreWLAN join was reached with the password, so it arrived (over stdin).
    expect((JSON.parse(readFileSync(file, 'utf8')) as { wifi: { ssid: string } }).wifi.ssid).toBe('Office')
  })

  it('failure path: a refused credential is E_DENIED and no command line carries either password', async () => {
    const { file, log } = setup()
    await withHelper(file, async (session) => {
      const result = await session.call({ id: 'j2', method: 'net.wifi.connect', params: { ssid: 'Office', password: WRONG } })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_DENIED')
      expect(JSON.stringify(result)).not.toContain(WRONG)
    })
    const text = readFileSync(log, 'utf8')
    expect(text).not.toContain(WRONG)
    expect(text).not.toContain(SECRET)
    expect((JSON.parse(readFileSync(file, 'utf8')) as { wifi: { ssid: string } }).wifi.ssid).toBe('Home')
  })

  it('failure path: an unknown network is E_UNSUPPORTED and a dry run joins nothing', async () => {
    const { file, log } = setup()
    await withHelper(file, async (session) => {
      const missing = await session.call({ id: 'j3', method: 'net.wifi.connect', params: { ssid: 'Nowhere', password: SECRET } })
      expect(missing.error?.code).toBe('E_UNSUPPORTED')
      const dry = await session.call({ id: 'j4', method: 'net.wifi.connect', params: { ssid: 'Office', password: SECRET }, dry_run: true })
      expect(dry.ok).toBe(true)
      expect(dry.dry_run).toBe(true)
    })
    expect(readFileSync(log, 'utf8')).not.toContain(SECRET)
    expect((JSON.parse(readFileSync(file, 'utf8')) as { wifi: { ssid: string } }).wifi.ssid).toBe('Home')
  })

  it('TypeScript side: the helper process is started with empty argv and the password rides stdin JSON', async () => {
    const { file } = setup()
    vi.mocked(spawn).mockClear()
    await withHelper(file, async (session) => {
      const result = await session.call({ id: 'j5', method: 'net.wifi.connect', params: { ssid: 'Office', password: SECRET } })
      // A join against a network whose psk is the secret only succeeds if the helper received it.
      expect(result.ok).toBe(true)
    })
    const calls = vi.mocked(spawn).mock.calls
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call[1]).toEqual([])
      expect(JSON.stringify(call)).not.toContain(SECRET)
    }
  })
})
