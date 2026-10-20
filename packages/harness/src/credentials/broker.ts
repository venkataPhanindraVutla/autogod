import { createLogger, type Logger } from '@omnis/shared'
import { CredentialError, isAbortError } from './errors.js'
import type { CredentialStore } from './keychain.js'
import { applyCredentialRefs, credentialReference, scanCredentialRefs } from './ref.js'

export interface CredentialBroker {
  /** The only form a model is given for a credential name. Does not read the store. */
  reference(name: string): string
  /** Deep copy for a prompt. References stay references. Does not read the store. */
  forModel(value: unknown): unknown
  /** Deep copy for the ledger. Same projection as `forModel`. Does not read the store. */
  forLedger(value: unknown): unknown
  /**
   * Deep copy for the tool boundary, with `{{cred:name}}` replaced by the
   * store value. The result is the secret; it is not logged.
   */
  inject(value: unknown, options?: { signal?: AbortSignal }): Promise<unknown>
}

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * JSON clone. `seen` is the current path so a diamond is copied twice and
 * a cycle still fails. Keys are passed through `onString` because a
 * reference may be the key.
 */
function mapJson(value: unknown, seen: WeakSet<object>, onString: (text: string) => string): unknown {
  if (typeof value === 'string') return onString(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new CredentialError('E_UNSUPPORTED', 'credential template must be JSON data')
    }
    return value
  }
  if (typeof value === 'boolean' || value === null) return value
  if (value === undefined) return undefined
  if (typeof value !== 'object') {
    throw new CredentialError('E_UNSUPPORTED', 'credential template must be JSON data')
  }
  if (seen.has(value)) {
    throw new CredentialError('E_UNSUPPORTED', 'credential template has a cycle')
  }
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) {
        throw new CredentialError('E_UNSUPPORTED', 'credential template must be JSON data')
      }
      const out: unknown[] = []
      for (const item of value) out.push(mapJson(item, seen, onString))
      return out
    }
    if (!isPlainObject(value) || Object.getOwnPropertySymbols(value).length > 0) {
      throw new CredentialError('E_UNSUPPORTED', 'credential template must be JSON data')
    }
    const entries: Array<[string, unknown]> = []
    for (const key of Object.keys(value)) {
      const nextKey = onString(key)
      const inner = value[key]
      if (inner === undefined) continue
      entries.push([nextKey, mapJson(inner, seen, onString)])
    }
    return Object.fromEntries(entries)
  } finally {
    seen.delete(value)
  }
}

function keepReferences(text: string): string {
  scanCredentialRefs(text)
  return text
}

export function createCredentialBroker(options: { store: CredentialStore; log?: Logger }): CredentialBroker {
  const store = options.store
  const log = options.log ?? createLogger()

  function project(value: unknown): unknown {
    try {
      return mapJson(value, new WeakSet(), keepReferences)
    } catch (error) {
      if (error instanceof CredentialError) {
        log.error('credential.rejected', { code: error.code })
      }
      throw error
    }
  }

  return {
    reference(name) {
      try {
        return credentialReference(name)
      } catch (error) {
        if (error instanceof CredentialError) {
          log.error('credential.rejected', { code: error.code })
        }
        throw error
      }
    },
    forModel: project,
    forLedger: project,
    async inject(value, callOptions) {
      const signal = callOptions?.signal
      if (signal?.aborted) {
        log.error('credential.aborted', { code: 'E_TIMEOUT' })
        throw new CredentialError('E_TIMEOUT', 'aborted before credential injection')
      }
      let names: Set<string>
      try {
        names = new Set()
        mapJson(value, new WeakSet(), (text) => {
          for (const name of scanCredentialRefs(text)) names.add(name)
          return text
        })
      } catch (error) {
        if (error instanceof CredentialError) {
          log.error('credential.rejected', { code: error.code })
        }
        throw error
      }
      const resolved = new Map<string, string>()
      const missing: string[] = []
      const ordered = [...names].sort()
      for (const name of ordered) {
        if (signal?.aborted) {
          log.error('credential.aborted', { code: 'E_TIMEOUT' })
          throw new CredentialError('E_TIMEOUT', 'aborted before credential injection')
        }
        const ref = `{{cred:${name}}}`
        let stored: string | null
        try {
          stored = await store.get(name, signal)
        } catch (error) {
          if (isAbortError(error) || signal?.aborted) {
            log.error('credential.aborted', { code: 'E_TIMEOUT' })
            throw new CredentialError('E_TIMEOUT', 'aborted before credential injection')
          }
          // Do not attach `cause` or copy `error.message`: both can carry the secret.
          log.error('credential.store_failed', { code: 'E_UNSUPPORTED', ref })
          throw new CredentialError('E_UNSUPPORTED', `credential store failed for ${ref}`)
        }
        if (typeof stored !== 'string') {
          if (stored === null) {
            missing.push(name)
            continue
          }
          log.error('credential.store_failed', { code: 'E_UNSUPPORTED', ref })
          throw new CredentialError('E_UNSUPPORTED', `credential store failed for ${ref}`)
        }
        resolved.set(name, stored)
      }
      if (missing.length > 0) {
        const refs = missing.map((name) => `{{cred:${name}}}`)
        log.error('credential.missing', { code: 'E_DENIED', refs })
        throw new CredentialError('E_DENIED', `missing credential ${refs.join(', ')}`)
      }
      const injected = mapJson(value, new WeakSet(), (text) => applyCredentialRefs(text, resolved))
      if (ordered.length > 0) {
        log.info('credential.inject', { refs: ordered.map((name) => `{{cred:${name}}}`) })
      }
      return injected
    },
  }
}
