import { currentPlatform, helperBinary, type PlatformOs } from '@omnis/shared/platform'
import { spawnHelper, type HelperCall, type HelperSession, type HelperToolResult } from './bridge.js'

const OS_NAMES: Record<PlatformOs, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }

/** The method a helper answers with its own method list. It is always allowed through the gate. */
export const CAPABILITIES_METHOD = 'helper.capabilities'

/** The methods a helper lists, or `'all'` when it does not implement `helper.capabilities` (the Swift helper). */
export type HelperCapabilities = ReadonlySet<string> | 'all'

/**
 * Reads the method list from a `helper.capabilities` reply. An ok reply with `after.methods` as a
 * string array is the list. An "unknown method" reply (the Swift helper) means every method is
 * supported. Any other failure is neither: `undefined`, so the caller asks again next time.
 */
export function parseCapabilities(result: HelperToolResult): HelperCapabilities | undefined {
  if (result.ok) {
    const after = result.after
    if (typeof after === 'object' && after !== null && Array.isArray((after as { methods?: unknown }).methods)) {
      const methods = (after as { methods: unknown[] }).methods
      if (methods.every((method): method is string => typeof method === 'string')) return new Set(methods)
    }
    return undefined
  }
  return result.error?.code === 'E_UNSUPPORTED' && /does not implement|unknown method/i.test(result.error.explanation)
    ? 'all'
    : undefined
}

/** Whether `text` is the gate's own reason ("<method> is not available on <os>"), which groups may pass on. */
export function isGateReason(text: string | undefined): text is string {
  return text !== undefined && /^[a-z_.]+ is not available on (macOS|Linux|Windows)$/.test(text)
}

function unsupported(request: HelperCall, os: PlatformOs): HelperToolResult {
  return {
    ok: false,
    dry_run: request.dry_run ?? false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the request was rejected before it ran',
    error: { code: 'E_UNSUPPORTED', explanation: `${request.method} is not available on ${OS_NAMES[os]}` },
  }
}

/**
 * Wraps a session so a method the helper does not list answers `E_UNSUPPORTED` ("not available on
 * <os>") without reaching it. The list is read on the first call through `cache`, which the caller
 * keys by binary. A reply that is neither a list nor "unknown method" is not cached: the call goes
 * through ungated and the next one asks again.
 */
export function gateByCapabilities(
  session: HelperSession,
  cache: { value?: HelperCapabilities },
  os: PlatformOs = currentPlatform().os,
): HelperSession {
  let pending: Promise<HelperCapabilities | undefined> | undefined
  async function capabilities(): Promise<HelperCapabilities | undefined> {
    if (cache.value) return cache.value
    pending ??= session
      .call({ id: 'capabilities', method: CAPABILITIES_METHOD })
      .then(parseCapabilities, () => undefined)
      .finally(() => {
        pending = undefined
      })
    const listed = await pending
    if (listed) cache.value = listed
    return listed
  }
  return {
    async call(request) {
      if (request.method === CAPABILITIES_METHOD) return session.call(request)
      const listed = await capabilities()
      if (listed && listed !== 'all' && !listed.has(request.method)) return unsupported(request, os)
      return session.call(request)
    },
    close() {
      session.close()
    },
  }
}

const capabilityCache = new Map<string, { value?: HelperCapabilities }>()
let cached: { key: string; session: HelperSession } | undefined

/**
 * The shared live helper session. `OMNIS_NATIVE_HELPER` (alias `OMNIS_MACOS_HELPER`) is read on
 * every call, so an unset variable keeps each group on its own unsupported or local path.
 * `OMNIS_<GROUP>_FIXTURE` variables are forwarded so the real helper can serve fixture state in
 * tests. Nothing else from the parent environment reaches the helper except the platform's base
 * env (`baseEnv`). Calls are gated by `helper.capabilities`, read once per binary.
 */
export function liveHelperSession(): HelperSession | undefined {
  const binary = helperBinary()
  if (!binary) return undefined
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && /^OMNIS_[A-Z]+_FIXTURE$/.test(name)) env[name] = value
  }
  const key = JSON.stringify([binary, env])
  if (cached?.key === key) return cached.session
  cached?.session.close()
  let capabilities = capabilityCache.get(binary)
  if (!capabilities) {
    capabilities = {}
    capabilityCache.set(binary, capabilities)
  }
  const session = gateByCapabilities(spawnHelper({ binary, env, timeoutMs: 60_000 }), capabilities)
  cached = { key, session }
  return session
}

/** Test and shutdown hook: drops the cached session and the capability lists. */
export function closeLiveHelperSession(): void {
  cached?.session.close()
  cached = undefined
  capabilityCache.clear()
}
