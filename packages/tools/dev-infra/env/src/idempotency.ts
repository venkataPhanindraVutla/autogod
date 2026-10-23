import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { failed } from './result.js'

interface Cached {
  argsJson: string
  result: ToolResultBody
}

const cache = new Map<string, Cached>()

/** Same key order independence as the MCP kit, so a retry compares the call and not the spelling. */
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function cacheKey(toolId: string, dryRun: boolean, key: string): string {
  return `${toolId}\0${dryRun ? 'dry' : 'live'}\0${key}`
}

export async function withIdempotency(
  toolId: string,
  args: unknown,
  ctx: ToolContext,
  execute: () => Promise<ToolResultBody>,
): Promise<ToolResultBody> {
  if (!ctx.dryRun && !ctx.idempotencyKey) {
    return failed(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call')
  }
  const argsJson = canonical(args)
  if (ctx.idempotencyKey) {
    const cached = cache.get(cacheKey(toolId, ctx.dryRun, ctx.idempotencyKey))
    if (cached) {
      if (cached.argsJson !== argsJson) {
        return failed(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments')
      }
      return structuredClone(cached.result)
    }
  }
  const result = await execute()
  // ADR-0011: only a success is replayed; a refusal must be able to run again under a later grant.
  if (ctx.idempotencyKey && result.ok) {
    cache.set(cacheKey(toolId, ctx.dryRun, ctx.idempotencyKey), { argsJson, result: structuredClone(result) })
  }
  return result
}
