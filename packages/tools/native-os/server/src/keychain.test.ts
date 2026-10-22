import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnHelper, type HelperSession } from './bridge.js'
import { buildHelperBinary } from './test-helper-binary.js'

// These suites compile or drive the Swift helper, which only exists on macOS (ADR-0010 §10).
const notDarwin = process.platform !== 'darwin'

// T-108. Fixture mode only: the real Keychain is never touched.
const SECRET = 'fake-secret-value-7731-xyz'
let binary = ''
let dir = ''
let fixture = ''
const sessions: HelperSession[] = []

beforeAll(async () => {
  if (notDarwin) return
  binary = await buildHelperBinary()
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-kc-'))
}, 240_000)
afterAll(() => {
  for (const session of sessions) session.close()
  rmSync(dir, { recursive: true, force: true })
})

function session(): HelperSession {
  fixture = path.join(dir, `fixture-${sessions.length}.json`)
  const opened = spawnHelper({ binary, env: { OMNIS_KEYCHAIN_FIXTURE: fixture }, timeoutMs: 20_000 })
  sessions.push(opened)
  return opened
}

const item = (service: string, extra: Record<string, string> = {}) => ({ service, account: 'main', ...extra })

describe.skipIf(notDarwin)('T-108 keychain helper (fixture mode)', () => {
  it('get/set/delete/exists round-trip through the compiled helper', async () => {
    const helper = session()
    const call = (method: string, params: Record<string, string>, dry_run?: boolean) =>
      helper.call({ id: 'r', method, params, ...(dry_run === undefined ? {} : { dry_run }) })
    expect((await call('keychain.exists', item('omnis.cred.a'))).after).toEqual({ exists: false })
    expect((await call('keychain.get', item('omnis.cred.a'))).after).toEqual({ exists: false })
    const set = await call('keychain.set', item('omnis.cred.a', { secret: SECRET }))
    expect(set.ok).toBe(true)
    expect(set.before).toEqual({ exists: false })
    expect(JSON.stringify(set)).not.toContain(SECRET)
    expect((await call('keychain.exists', item('omnis.cred.a'))).after).toEqual({ exists: true })
    expect((await call('keychain.get', item('omnis.cred.a'))).after).toEqual({ exists: true, secret: SECRET })
    const dry = await call('keychain.delete', item('omnis.cred.a'), true)
    expect(dry).toMatchObject({ ok: true, dry_run: true })
    expect((await call('keychain.exists', item('omnis.cred.a'))).after).toEqual({ exists: true })
    expect((await call('keychain.set', item('omnis.cred.a', { secret: 'second' }))).before).toEqual({ exists: true })
    expect((await call('keychain.get', item('omnis.cred.a'))).after).toEqual({ exists: true, secret: 'second' })
    expect((await call('keychain.delete', item('omnis.cred.a'))).after).toEqual({ exists: false })
    expect((await call('keychain.exists', item('omnis.cred.a'))).after).toEqual({ exists: false })
  })

  it('a service outside omnis. is E_DENIED and never reaches the store', async () => {
    const helper = session()
    for (const method of ['keychain.get', 'keychain.set', 'keychain.delete', 'keychain.exists']) {
      const result = await helper.call({
        id: 'd',
        method,
        params: item('com.apple.account', { secret: SECRET }),
      })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_DENIED')
      expect(JSON.stringify(result)).not.toContain(SECRET)
    }
    // The fixture file was never created: no store access happened.
    expect(() => readFileSync(fixture)).toThrow()
    const odd = await helper.call({ id: 'e', method: 'keychain.get', params: item('omnis.') })
    expect(odd.ok).toBe(true)
  })

  it('rejects malformed accounts, services and secrets as E_UNSUPPORTED', async () => {
    const helper = session()
    const bad: Array<[string, Record<string, string>]> = [
      ['keychain.get', { service: 'omnis.x', account: '' }],
      ['keychain.get', { service: 'omnis.x', account: 'a\u0007b' }],
      ['keychain.get', { service: 'omnis.x', account: 'a'.repeat(129) }],
      ['keychain.get', { service: `omnis.${'s'.repeat(130)}`, account: 'a' }],
      ['keychain.set', { service: 'omnis.x', account: 'a' }],
      ['keychain.set', { service: 'omnis.x', account: 'a', secret: '' }],
    ]
    for (const [method, params] of bad) {
      const result = await helper.call({ id: 'b', method, params })
      expect(result.error?.code, JSON.stringify(params)).toBe('E_UNSUPPORTED')
    }
  })

  it('keeps the secret out of argv, env and stderr', async () => {
    fixture = path.join(dir, 'fixture-secret.json')
    const child = spawn(binary, [], {
      env: { PATH: '/usr/bin:/bin', OMNIS_KEYCHAIN_FIXTURE: fixture },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    const lines: string[] = []
    let pending = ''
    child.stdout.on('data', (chunk: Buffer) => {
      pending += chunk.toString()
      let at = pending.indexOf('\n')
      while (at !== -1) {
        lines.push(pending.slice(0, at))
        pending = pending.slice(at + 1)
        at = pending.indexOf('\n')
      }
    })
    const send = async (method: string, params: Record<string, string>): Promise<string> => {
      const before = lines.length
      child.stdin.write(`${JSON.stringify({ id: 'x', method, params })}\n`)
      for (let i = 0; i < 400 && lines.length === before; i++) await new Promise((r) => setTimeout(r, 25))
      return lines[before] ?? ''
    }
    expect(await send('keychain.set', item('omnis.cred.s', { secret: SECRET }))).not.toContain(SECRET)
    // While the helper is alive and holds the secret, ps must not show it.
    const argv = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' })
    expect(argv).not.toContain(SECRET)
    expect(JSON.stringify(process.argv)).not.toContain(SECRET)
    const envNow = execFileSync('/bin/ps', ['-E', '-o', 'command=', '-p', String(child.pid)], { encoding: 'utf8' })
    expect(envNow).not.toContain(SECRET)
    expect(await send('keychain.exists', item('omnis.cred.s'))).not.toContain(SECRET)
    expect(await send('keychain.delete', item('omnis.cred.s'))).not.toContain(SECRET)
    expect(await send('keychain.get', item('omnis.cred.s', { secret: SECRET }))).not.toContain(SECRET)
    expect(await send('keychain.get', item('other.cred', { secret: SECRET }))).not.toContain(SECRET)
    child.stdin.end()
    await new Promise((resolve) => child.on('close', resolve))
    expect(stderr).not.toContain(SECRET)
  })

  it('reports an unreadable fixture as E_UNSUPPORTED without echoing its contents', async () => {
    const helper = session()
    writeFileSync(fixture, `not json ${SECRET}`)
    const result = await helper.call({ id: 'u', method: 'keychain.get', params: item('omnis.cred.a') })
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })
})
