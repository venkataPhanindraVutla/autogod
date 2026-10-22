import { createCredentialBroker, createKeychainAdapter, credentialReference } from '../credentials/index.js'
import type { HelperKeychainBackend } from '../credentials/index.js'

/** `omnis.cred.openai` in the Keychain; the model never sees the value, only this reference. */
export const OPENAI_CREDENTIAL = 'openai'

export interface ApiKeySource {
  /** The current key. Reads through the broker each time, so a key set later is used. */
  resolve(signal?: AbortSignal): Promise<string>
  /** Stores the key. The value is never logged or returned. */
  set(key: string): Promise<void>
}

/**
 * `override` is OMNIS_MODEL_API_KEY, a dev convenience that wins over the Keychain
 * and is never written to it.
 */
export function createApiKeySource(options: { backend: HelperKeychainBackend; override?: string }): ApiKeySource {
  const broker = createCredentialBroker({ store: createKeychainAdapter(options.backend) })
  const reference = credentialReference(OPENAI_CREDENTIAL)
  return {
    async resolve(signal) {
      if (options.override) return options.override
      const injected = await broker.inject(reference, { signal })
      if (typeof injected !== 'string') throw new Error('model API key is not available')
      return injected
    },
    async set(key) {
      await options.backend.write(OPENAI_CREDENTIAL, key)
    },
  }
}
