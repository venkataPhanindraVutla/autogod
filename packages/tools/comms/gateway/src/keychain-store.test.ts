import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { GatewayError } from './errors.js'
import { createHelperSecureStore, createSecureStoreFromEnv } from './keychain-store.js'
import { buildHelperForTest } from './testing/helper-binary.js'

// T-108. Fixture-mode helper only; never the real Keychain.
const TOKEN = JSON.stringify({ access_token: 'fake-access-4417', expires_at: null, scope: 'mail' })
let binary = ''
let dir = ''

// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  binary = await buildHelperForTest()
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-gw-kc-'))
}, 240_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform !== 'darwin')('T-108 gateway SecureStore adapter (fixture-mode helper)', () => {
  it('round-trips a token bundle under omnis.oauth.<provider>-<account>', async () => {
    const fixturePath = path.join(dir, 'rt.json')
    const store = createHelperSecureStore({ binary, fixturePath, timeoutMs: 20_000 })
    const key = 'omnis.oauth.google-work'
    expect(await store.get(key)).toBeNull()
    await store.set(key, TOKEN)
    expect(await store.get(key)).toBe(TOKEN)
    expect(readFileSync(fixturePath, 'utf8')).toContain('omnis.oauth.google-work')
    await store.delete(key)
    expect(await store.get(key)).toBeNull()
  })

  it('refuses a key outside omnis.oauth. as E_DENIED before spawning the helper', async () => {
    const store = createHelperSecureStore({ binary: path.join(dir, 'never-run') })
    await expect(store.get('omnis.cred.github')).rejects.toMatchObject({ code: 'E_DENIED' })
    await expect(store.set('login.password', 'x')).rejects.toMatchObject({ code: 'E_DENIED' })
  })

  it('an unusable helper is E_UNSUPPORTED with fixed text', async () => {
    const store = createHelperSecureStore({ binary: path.join(dir, 'missing'), timeoutMs: 2_000 })
    const error = await store.set('omnis.oauth.google-work', TOKEN).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GatewayError)
    expect((error as GatewayError).code).toBe('E_UNSUPPORTED')
    expect((error as GatewayError).message).not.toContain('fake-access')
  })

  it('without OMNIS_MACOS_HELPER tokens are unavailable with E_UNSUPPORTED and an explanation', async () => {
    const store = createSecureStoreFromEnv({})
    const error = await store.get('omnis.oauth.google-work').catch((e: unknown) => e)
    expect((error as GatewayError).code).toBe('E_UNSUPPORTED')
    expect((error as GatewayError).message).toContain('OMNIS_MACOS_HELPER')
    expect(createSecureStoreFromEnv({ OMNIS_MACOS_HELPER: binary })).toBeDefined()
  })
})
