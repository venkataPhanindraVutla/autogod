import path from 'node:path'
import { CapabilitySchema } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool } from '../../../../shared/src/index.js'
import { planDocument } from './fidelity.js'
import { DocArgsSchema, extensionMatches } from './schema.js'
import { createSpawnDocAdapter } from './spawn.js'
import type { DocAdapter } from './spawn.js'
import { OUTSIDE_ROOT, confine } from './roots.js'
import {
  fingerprint,
  keyFailure,
  lookup,
  outputState,
  report,
  requireDir,
  requireFile,
  schemaFailure,
  store,
  timeoutFailure,
  writeOutput,
} from './support.js'
import type { CacheEntry } from './support.js'
import { failedResult } from './result.js'
import type { Logger } from '../../../../shared/src/index.js'

const IDEMPOTENCY = 'files.convert.doc'

export function createConvertDocTool(options?: {
  adapter?: DocAdapter
  logger?: Logger
  roots?: readonly string[]
}) {
  const capability = CapabilitySchema.parse({
    id: 'files.convert.doc',
    tier: 1,
    rungs: ['T0', 'T2'],
    dry_run: true,
    idempotency_key: IDEMPOTENCY,
    tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
  })
  const adapter = options?.adapter ?? createSpawnDocAdapter()
  const logger = options?.logger ?? createLogger()
  const roots = options?.roots ?? []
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
      const meta = { from: parsed.data.from, to: parsed.data.to }
      const plannedEarly = planDocument(parsed.data.source, parsed.data.dest, parsed.data.from, parsed.data.to)
      if (!plannedEarly.ok) {
        return report(logger, capability.id, ctx, meta, failedResult({ dryRun: ctx.dryRun, ...plannedEarly }))
      }
      const sourceGate = await confine(parsed.data.source, roots)
      const destGate = await confine(parsed.data.dest, roots)
      if (!sourceGate.ok || !destGate.ok) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: OUTSIDE_ROOT,
        }))
      }
      const source = sourceGate.path
      const dest = destGate.path
      const stamp = fingerprint({ ...parsed.data, source, dest })
      const hit = lookup(cache, ctx, stamp)
      if (hit === 'conflict') {
        return report(logger, capability.id, ctx, {}, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'idempotency key was already used with different arguments',
        }))
      }
      if (hit !== 'miss') return hit
      if (!extensionMatches(source, parsed.data.from) || !extensionMatches(dest, parsed.data.to)) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_UNSUPPORTED',
          explanation: 'the path extension does not match the requested format',
        }))
      }
      const planned = planDocument(source, dest, parsed.data.from, parsed.data.to)
      if (!planned.ok) {
        return report(logger, capability.id, ctx, meta, failedResult({ dryRun: ctx.dryRun, ...planned }))
      }
      const readable = await requireFile(source, roots)
      const parent = await requireDir(path.dirname(dest), roots)
      if (readable === 'outside' || parent === 'outside') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: OUTSIDE_ROOT,
        }))
      }
      if (readable !== 'ok' || parent !== 'ok') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the input is not readable or the output directory is not writable',
        }))
      }
      const state = await outputState(dest)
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
        roots,
        parentDir: path.dirname(dest),
        output: dest,
        before: { output_exists: state === 'file' },
        preview: { ...fields, source, dest, argv: planned.plan.argv },
        liveAfter: { ...fields, source, dest },
        apply: (signal) => adapter.run(planned.plan, signal),
      })
      return store(cache, ctx, stamp, report(logger, capability.id, ctx, fields, result))
    },
  })
}
