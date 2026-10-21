import type { SecureStore } from '../secure-store.js'

/** Test fake. Never touches the OS keychain or the disk. */
export function createMemorySecureStore(): SecureStore & { keys(): string[]; dump(): string } {
  const map = new Map<string, string>()
  return {
    async get(key) {
      return map.get(key) ?? null
    },
    async set(key, value) {
      map.set(key, value)
    },
    async delete(key) {
      map.delete(key)
    },
    keys: () => [...map.keys()],
    dump: () => JSON.stringify([...map.entries()]),
  }
}
