import { CredentialError, isAbortError } from './errors.js'
import { CredentialNameSchema } from './ref.js'

/**
 * OS keychain port. Phase 0 does not touch the OS, so this adapter never
 * calls the macOS `security` CLI and never reads the home directory.
 * Tests inject a backend. `null` means the name is absent; an empty
 * string is a stored value.
 */
export interface KeychainBackend {
  read(name: string, signal?: AbortSignal): Promise<string | null>
}

export interface CredentialStore {
  get(name: string, signal?: AbortSignal): Promise<string | null>
}

export function createKeychainAdapter(backend: KeychainBackend): CredentialStore {
  return {
    async get(name, signal) {
      const parsed = CredentialNameSchema.safeParse(name)
      if (!parsed.success) {
        throw new CredentialError('E_DENIED', 'credential name is not a {{cred:name}} token')
      }
      if (signal?.aborted) {
        throw new CredentialError('E_TIMEOUT', 'aborted before the keychain read')
      }
      let value: string | null
      try {
        value = await backend.read(parsed.data, signal)
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) {
          throw new CredentialError('E_TIMEOUT', 'aborted before the keychain read')
        }
        // The backend message is dropped: it may contain the secret.
        throw new CredentialError('E_UNSUPPORTED', 'keychain read failed')
      }
      if (typeof value !== 'string') {
        if (value === null) return null
        throw new CredentialError('E_UNSUPPORTED', 'keychain read failed')
      }
      return value
    },
  }
}
