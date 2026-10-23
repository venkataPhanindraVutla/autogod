import { ContractError } from '../errors.js'
import type { ArgsSchema, Grant } from './types.js'

/** Stands in for the grant's roots while the kit validates a call that has no grant yet. Never used to touch a file. */
const VALIDATION_ROOT = '/'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** ADR-0011 reserved argument keys; the same list as capability-spec's RESERVED_ARG_KEYS (shared cannot import it). */
const RESERVED = ['grant', 'policy', 'allowed_tier', 'confirmed', 'resend_confirmed', 'roots', 'org_domains', 'bin']

function without(schema: unknown, keys: ReadonlySet<string>): unknown {
  if (Array.isArray(schema)) return schema.map((item) => without(item, keys))
  if (!isRecord(schema)) return schema
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'properties' && isRecord(value)) {
      out.properties = Object.fromEntries(Object.entries(value).filter(([name]) => !keys.has(name)).map(([name, inner]) => [name, without(inner, keys)]))
    } else if (key === 'required' && Array.isArray(value)) {
      out.required = value.filter((name) => typeof name !== 'string' || !keys.has(name))
    } else {
      out[key] = without(value, keys)
    }
  }
  return out
}

/**
 * T-025 (ADR-0011): a tool whose internal arguments carry values the harness supplies (`roots`, a derived `policy`,
 * a fixed `bin`) publishes and accepts them without those keys. The planner never sees them, a call that names any
 * reserved key is refused, and the tool fills them itself from the grant. The internal schema still checks every
 * other field here, before the call reaches the tool; `placeholder` satisfies its required supplied fields meanwhile.
 */
export function grantSuppliedArgs(inner: ArgsSchema, supplied: readonly string[], placeholder: Record<string, unknown> = {}): ArgsSchema {
  const hidden = new Set(supplied)
  return {
    parse(input: unknown): unknown {
      if (isRecord(input)) {
        const named = RESERVED.filter((key) => Object.hasOwn(input, key))
        if (named.length > 0) throw new ContractError(`${named.join(', ')} come from the harness, never from the arguments`)
      }
      const parsed = inner.parse({ ...(isRecord(input) ? input : {}), ...placeholder })
      if (!isRecord(parsed)) return parsed
      return Object.fromEntries(Object.entries(parsed).filter(([key]) => !hidden.has(key)))
    },
    toJSONSchema(): Record<string, unknown> {
      return without(inner.toJSONSchema(), hidden) as Record<string, unknown>
    },
  }
}

/** The common case: only `roots` is supplied, from the grant (`withGrantRoots`). */
export function grantRootedArgs(inner: ArgsSchema): ArgsSchema {
  return grantSuppliedArgs(inner, ['roots'], { roots: [VALIDATION_ROOT] })
}

/** The arguments the tool works with: the call's own, plus the roots the harness granted. No grant, no roots. */
export function withGrantRoots(input: unknown, grant: Grant | undefined): Record<string, unknown> {
  return { ...(isRecord(input) ? input : {}), roots: [...(grant?.roots ?? [])] }
}
