import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createCredentialBroker } from './broker.js'
import { CredentialError } from './errors.js'
import { buildHelperForTest } from './helper-binary.test-support.js'
import { createHelperKeychainBackend } from './helper-keychain.js'
import { createKeychainAdapter } from './keychain.js'

// T-108. Fixture-mode helper only; never the real Keychain.
const SECRET = 'fake-broker-secret-5521'
let binary = ''
let dir = ''

// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  binary = await buildHelperForTest()
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-harness-kc-'))
}, 240_000)
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe.skipIf(process.platform !== 'darwin')('T-108 harness KeychainBackend (fixture-mode helper)', () => {
  it('round-trips through the helper under omnis.cred.<name>', async () => {
    const fixturePath = path.join(dir, 'rt.json')
    const backend = createHelperKeychainBackend({ binary, fixturePath, timeoutMs: 20_000 })
    expect(await backend.read('github')).toBeNull()
    expect(await backend.exists('github')).toBe(false)
    await backend.write('github', SECRET)
    expect(await backend.exists('github')).toBe(true)
    expect(await backend.read('github')).toBe(SECRET)
    expect(readFileSync(fixturePath, 'utf8')).toContain('"service":"omnis.cred.github"')
    await backend.remove('github')
    expect(await backend.read('github')).toBeNull()
  })

  it('serves the credential broker through createKeychainAdapter', async () => {
    const backend = createHelperKeychainBackend({ binary, fixturePath: path.join(dir, 'broker.json'), timeoutMs: 20_000 })
    await backend.write('api-key', SECRET)
    const broker = createCredentialBroker({ store: createKeychainAdapter(backend) })
    const injected = await broker.inject({ header: 'Bearer {{cred:api-key}}' })
    expect(injected).toEqual({ header: `Bearer ${SECRET}` })
    await expect(broker.inject({ header: '{{cred:absent}}' })).rejects.toMatchObject({ code: 'E_DENIED' })
  })

  it('fails closed without echoing the secret when the helper is unusable', async () => {
    const backend = createHelperKeychainBackend({ binary: path.join(dir, 'missing-helper'), timeoutMs: 2_000 })
    const adapter = createKeychainAdapter(backend)
    const error = await adapter.get('x').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(CredentialError)
    expect((error as CredentialError).code).toBe('E_UNSUPPORTED')
  })

  it('maps an aborted signal to E_TIMEOUT', async () => {
    const backend = createHelperKeychainBackend({ binary, fixturePath: path.join(dir, 'abort.json') })
    const controller = new AbortController()
    controller.abort()
    await expect(createKeychainAdapter(backend).get('x', controller.signal)).rejects.toMatchObject({ code: 'E_TIMEOUT' })
  })
})
