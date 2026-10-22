import { CapabilitySchema, ToolResultSchema } from '../../../../capability-spec/src/index.js'
import type { ErrorCode, ToolResult } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool, OmnisError } from '../../../../shared/src/index.js'
import type { Logger, ToolContext, ToolDefinition } from '../../../../shared/src/index.js'
import { failedResult } from '../../convert/src/result.js'
import { fingerprint, keyFailure, lookup, report, schemaFailure, store, timeoutFailure } from '../../convert/src/support.js'
import type { CacheEntry } from '../../convert/src/support.js'
import type { z } from './zod.js'

export type { Logger, ToolContext, ToolResult }
export { failedResult }

interface MediaToolSpec<S extends z.ZodType> {
  id: string
  description: string
  tier: 0 | 1 | 2 | 3
  rungs: readonly ('T0' | 'T2')[]
  mutating: boolean
  escalation: readonly { trigger: 'path_outside_root'; raise_to: 3 }[]
  schema: S
  logger: Logger | undefined
  run(args: z.infer<S>, ctx: ToolContext): Promise<ToolResult>
}

/**
 * One definition for every media capability: schema check, abort, idempotency key and replay,
 * and one place that turns a thrown OmnisError into a typed failure. A run function throws
 * OmnisError(code, text) to refuse; nothing else escapes this wrapper, and logs carry only the
 * capability id, the dry-run flag and the outcome (never a path, a track name or a pixel).
 */
export function defineMediaTool<S extends z.ZodType>(spec: MediaToolSpec<S>): ToolDefinition {
  const capability = CapabilitySchema.parse({
    id: spec.id,
    tier: spec.tier,
    rungs: spec.rungs,
    dry_run: true,
    idempotency_key: spec.id,
    tier_escalation: spec.escalation,
  })
  const logger = spec.logger ?? createLogger()
  const cache = new Map<string, CacheEntry>()
  return defineTool({
    id: capability.id,
    description: spec.description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? spec.id,
    tier_escalation: capability.tier_escalation,
    args: {
      parse: (input: unknown) => spec.schema.parse(input),
      toJSONSchema: () => (spec.schema as unknown as { toJSONSchema(): Record<string, unknown> }).toJSONSchema(),
    },
    async run(input, ctx) {
      const parsed = spec.schema.safeParse(input)
      if (!parsed.success) return report(logger, spec.id, ctx, {}, schemaFailure(ctx))
      if (ctx.signal?.aborted) return report(logger, spec.id, ctx, {}, timeoutFailure(ctx))
      if (spec.mutating && !ctx.dryRun && !ctx.idempotencyKey) return report(logger, spec.id, ctx, {}, keyFailure())
      const stamp = fingerprint(parsed.data)
      if (spec.mutating) {
        const hit = lookup(cache, ctx, stamp)
        if (hit === 'conflict') {
          return report(logger, spec.id, ctx, {}, failedResult({
            dryRun: ctx.dryRun,
            code: 'E_DENIED',
            explanation: 'idempotency key was already used with different arguments',
          }))
        }
        if (hit !== 'miss') return hit
      }
      let result: ToolResult
      try {
        result = ToolResultSchema.parse(await spec.run(parsed.data as z.infer<S>, ctx))
      } catch (error) {
        result = failedResult({ dryRun: ctx.dryRun, ...refusal(error, ctx) })
      }
      report(logger, spec.id, ctx, {}, result)
      return spec.mutating ? store(cache, ctx, stamp, result) : result
    },
  })
}

const CODES: readonly string[] = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL']

function refusal(error: unknown, ctx: ToolContext): { code: ErrorCode; explanation: string } {
  if (error instanceof OmnisError && CODES.includes(error.code)) {
    return { code: error.code as ErrorCode, explanation: error.message }
  }
  if (ctx.signal?.aborted) return { code: 'E_TIMEOUT', explanation: 'the operation was cancelled' }
  return { code: 'E_UNSUPPORTED', explanation: 'the operation failed before the OS confirmed it' }
}

/** Tracks and file names are third-party text: a result that carries them is tool output. */
export function withUntrusted(result: ToolResult): ToolResult {
  return { ...result, untrusted: { source: 'tool_output' } }
}
