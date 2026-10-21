import { spawnHelper, type HelperSession } from './bridge.js'

let cached: { key: string; session: HelperSession } | undefined

/**
 * The shared live helper session. `OMNIS_MACOS_HELPER` is read on every call, so an unset
 * variable keeps each group on its own unsupported or local path. `OMNIS_<GROUP>_FIXTURE`
 * variables are forwarded so the real compiled helper can serve fixture state in tests.
 * Nothing else from the parent environment reaches the helper.
 */
export function liveHelperSession(): HelperSession | undefined {
  const binary = process.env.OMNIS_MACOS_HELPER
  if (!binary) return undefined
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && /^OMNIS_[A-Z]+_FIXTURE$/.test(name)) env[name] = value
  }
  const key = JSON.stringify([binary, env])
  if (cached?.key === key) return cached.session
  cached?.session.close()
  const session = spawnHelper({ binary, env, timeoutMs: 60_000 })
  cached = { key, session }
  return session
}

/** Test and shutdown hook: drops the cached session. */
export function closeLiveHelperSession(): void {
  cached?.session.close()
  cached = undefined
}
