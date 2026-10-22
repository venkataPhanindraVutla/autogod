import { describe, expect, it } from 'vitest'
import { createSecureStoreFromEnv } from './keychain-store.js'

// T-402: the OAuth store is the helper's keychain.* on every OS (Credential Manager on Windows); only the env name matters.
describe('SecureStore from the environment', () => {
  it('names OMNIS_NATIVE_HELPER when no helper is configured', async () => {
    const store = createSecureStoreFromEnv({})
    await expect(store.get('omnis.oauth.gmail.me')).rejects.toMatchObject({ code: 'E_UNSUPPORTED', message: expect.stringContaining('OMNIS_NATIVE_HELPER') })
  })

  it('uses the helper from either env name, and still guards the namespace first', async () => {
    for (const env of [{ OMNIS_NATIVE_HELPER: '/nonexistent/helper' }, { OMNIS_MACOS_HELPER: '/nonexistent/helper' }]) {
      const store = createSecureStoreFromEnv(env)
      await expect(store.get('omnis.oauth.gmail.me')).rejects.toMatchObject({ code: 'E_UNSUPPORTED', message: 'the keychain helper could not be started' })
      await expect(store.get('login.example.com')).rejects.toMatchObject({ code: 'E_DENIED' })
    }
  })
})
