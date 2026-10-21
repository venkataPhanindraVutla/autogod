/**
 * Token storage port. Production injects a Keychain-backed implementation
 * (the app layer owns that adapter); tests inject the in-memory fake.
 * `null` means absent. Implementations must not put values in thrown
 * messages.
 */
export interface SecureStore {
  get(key: string, signal?: AbortSignal): Promise<string | null>
  set(key: string, value: string, signal?: AbortSignal): Promise<void>
  delete(key: string, signal?: AbortSignal): Promise<void>
}
