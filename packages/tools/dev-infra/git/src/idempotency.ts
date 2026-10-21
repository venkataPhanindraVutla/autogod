import { createHash } from 'node:crypto'
import type { ToolContext, ToolResultBody } from '../../../../shared/src/index.js'
import { failed, KEY_REUSED, NEEDS_KEY } from './result.js'

interface Cached {
  fingerprint: string
  result: ToolResultBody
}

const cache = new Map<string, Cached>()

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function cacheKey(toolId: string, dryRun: boolean, key: string): string {
  return `${toolId}\0${dryRun ? 'dry' : 'live'}\0${key}`
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex')
}

export async function withIdempotency(
  toolId: string,
  args: unknown,
  ctx: ToolContext,
  execute: () => Promise<ToolResultBody>,
): Promise<ToolResultBody> {
  if (!ctx.dryRun && !ctx.idempotencyKey) {
    return failed(false, 'E_UNSUPPORTED', NEEDS_KEY, null)
  }
  const digest = fingerprint(args)
  if (ctx.idempotencyKey) {
    const cached = cache.get(cacheKey(toolId, ctx.dryRun, ctx.idempotencyKey))
    if (cached) {
      if (cached.fingerprint !== digest) return failed(ctx.dryRun, 'E_DENIED', KEY_REUSED, null)
      return structuredClone(cached.result)
    }
  }
  const result = await execute()
  if (ctx.idempotencyKey) {
    cache.set(cacheKey(toolId, ctx.dryRun, ctx.idempotencyKey), { fingerprint: digest, result: structuredClone(result) })
  }
  return result
}
