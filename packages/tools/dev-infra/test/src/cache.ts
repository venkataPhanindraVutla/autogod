import { createHash } from 'node:crypto'
import type { ToolResult } from './deps.js'

interface Entry {
  fingerprint: string
  result: ToolResult
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export type CacheLookup =
  | { kind: 'miss' }
  | { kind: 'hit'; result: ToolResult }
  | { kind: 'conflict' }

export function takeCached(
  cache: Map<string, Entry>,
  dryRun: boolean,
  key: string | undefined,
  args: unknown,
): CacheLookup {
  if (!key) return { kind: 'miss' }
  const cached = cache.get(`${dryRun ? 'dry' : 'live'}:${key}`)
  if (!cached) return { kind: 'miss' }
  if (cached.fingerprint !== fingerprint(args)) return { kind: 'conflict' }
  return { kind: 'hit', result: cached.result }
}

export function storeCached(
  cache: Map<string, Entry>,
  dryRun: boolean,
  key: string | undefined,
  args: unknown,
  result: ToolResult,
  store: boolean,
): void {
  if (!store || !key) return
  cache.set(`${dryRun ? 'dry' : 'live'}:${key}`, { fingerprint: fingerprint(args), result })
}
