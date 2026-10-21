import type { ToolResultBody } from './deps.js'
import { failed } from './result.js'

interface Cached {
  argsJson: string
  result: ToolResultBody
}

const cache = new Map<string, Cached>()

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

export function recall(
  scope: string,
  dryRun: boolean,
  key: string | undefined,
  args: unknown,
): { status: 'miss' } | { status: 'hit'; result: ToolResultBody } | { status: 'mismatch'; result: ToolResultBody } {
  if (!key) return { status: 'miss' }
  const cached = cache.get(`${scope}:${dryRun ? 'dry' : 'live'}:${key}`)
  if (!cached) return { status: 'miss' }
  if (cached.argsJson !== canonical(args)) {
    return {
      status: 'mismatch',
      result: failed(dryRun, 'E_DENIED', 'idempotency key was already used with different arguments'),
    }
  }
  return { status: 'hit', result: cached.result }
}

export function remember(
  scope: string,
  dryRun: boolean,
  key: string | undefined,
  args: unknown,
  result: ToolResultBody,
): ToolResultBody {
  if (key) {
    cache.set(`${scope}:${dryRun ? 'dry' : 'live'}:${key}`, { argsJson: canonical(args), result })
  }
  return result
}

export function requireLiveKey(dryRun: boolean, key: string | undefined): ToolResultBody | null {
  if (dryRun || key) return null
  return failed(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call')
}
