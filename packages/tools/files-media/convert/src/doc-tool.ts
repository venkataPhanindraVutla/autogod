import path from 'node:path'
import { CapabilitySchema } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool } from '../../../../shared/src/index.js'
import { planDocument } from './fidelity.js'
import { DocArgsSchema, extensionMatches } from './schema.js'
import { createSpawnDocAdapter } from './spawn.js'
import type { DocAdapter } from './spawn.js'
import {
  fingerprint,
  keyFailure,
  lookup,
  outputState,
  report,
  requireDir,
  requireFile,
  resolvedPath,
  schemaFailure,
  store,
  timeoutFailure,
  writeOutput,
} from './support.js'
import type { CacheEntry } from './support.js'
import { failedResult } from '../../archive/src/result.js'
import type { Logger } from '../../../../shared/src/index.js'

const IDEMPOTENCY = 'files.convert_doc'

export function createConvertDocTool(options?: { adapter?: DocAdapter; logger?: Logger }) {
  const capability = CapabilitySchema.parse({
    id: 'files.convert_doc',
    tier: 1,
    rungs: ['T0', 'T2'],
    dry_run: true,
    idempotency_key: IDEMPOTENCY,
    tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
  })
  const adapter = options?.adapter ?? createSpawnDocAdapter()
  const logger = options?.logger ?? createLogger()
  const cache = new Map<string, CacheEntry>()
  return defineTool({
    id: capability.id,
    description:
      'Convert docx, markdown, html, and txt. DOCX to PDF uses LibreOffice so styles, tables, and embedded images stay intact.',
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? IDEMPOTENCY,
    tier_escalation: capability.tier_escalation,
    args: {
      parse(input: unknown) {
        return DocArgsSchema.parse(input)
      },
      toJSONSchema() {
        return DocArgsSchema.toJSONSchema() as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      const parsed = DocArgsSchema.safeParse(args)
      if (!parsed.success) return report(logger, capability.id, ctx, {}, schemaFailure(ctx))
      if (ctx.signal?.aborted) return report(logger, capability.id, ctx, {}, timeoutFailure(ctx))
      if (!ctx.dryRun && !ctx.idempotencyKey) return report(logger, capability.id, ctx, {}, keyFailure())
      const input = resolvedPath(parsed.data.input)
      const output = resolvedPath(parsed.data.output)
      const stamp = fingerprint({ ...parsed.data, input, output })
      const hit = lookup(cache, ctx, stamp)
      if (hit === 'conflict') {
        return report(logger, capability.id, ctx, {}, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'idempotency key was already used with different arguments',
        }))
      }
      if (hit !== 'miss') return hit
      const meta = { from: parsed.data.from, to: parsed.data.to }
      if (!extensionMatches(input, parsed.data.from) || !extensionMatches(output, parsed.data.to)) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_UNSUPPORTED',
          explanation: 'the path extension does not match the requested format',
        }))
      }
      const planned = planDocument(input, output, parsed.data.from, parsed.data.to)
      if (!planned.ok) {
        return report(logger, capability.id, ctx, meta, failedResult({ dryRun: ctx.dryRun, ...planned }))
      }
      if ((await requireFile(input)) !== 'ok' || (await requireDir(path.dirname(output))) !== 'ok') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the input is not readable or the output directory is not writable',
        }))
      }
      const state = await outputState(output)
      if (state === 'blocked') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the output path cannot be replaced',
        }))
      }
      const fields = { ...meta, engine: planned.plan.engine, rung: planned.plan.rung }
      const result = await writeOutput({
        ctx,
        parentDir: path.dirname(output),
        output,
        before: { output_exists: state === 'file' },
        preview: { ...fields, argv: planned.plan.argv, output },
        liveAfter: { ...fields, output },
        apply: (signal) => adapter.run(planned.plan, signal),
      })
      return store(cache, ctx, stamp, report(logger, capability.id, ctx, fields, result))
    },
  })
}
