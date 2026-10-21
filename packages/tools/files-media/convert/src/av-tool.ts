import path from 'node:path'
import { CapabilitySchema } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool } from '../../../../shared/src/index.js'
import type { Logger } from '../../../../shared/src/index.js'
import { failedResult } from './result.js'
import { buildFfmpegArgs } from './ffmpeg-args.js'
import { AvArgsSchema, extensionMatches } from './schema.js'
import { createSpawnAvAdapter } from './spawn.js'
import type { AvAdapter } from './spawn.js'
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

const IDEMPOTENCY = 'files.convert_av'

export function createConvertAvTool(options?: {
  adapter?: AvAdapter
  logger?: Logger
  roots?: readonly string[]
}) {
  const capability = CapabilitySchema.parse({
    id: 'files.convert_av',
    tier: 1,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: IDEMPOTENCY,
    tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
  })
  const adapter = options?.adapter ?? createSpawnAvAdapter()
  const logger = options?.logger ?? createLogger()
  const roots = options?.roots ?? []
  const cache = new Map<string, CacheEntry>()
  return defineTool({
    id: capability.id,
    description:
      'Transcode mov, mp4, avi, mkv, and webm, or extract audio to mp3, wav, or aac. ffmpeg arguments come from typed fields.',
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? IDEMPOTENCY,
    tier_escalation: capability.tier_escalation,
    args: {
      parse(input: unknown) {
        return AvArgsSchema.parse(input)
      },
      toJSONSchema() {
        return AvArgsSchema.toJSONSchema() as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      const parsed = AvArgsSchema.safeParse(args)
      if (!parsed.success) return report(logger, capability.id, ctx, {}, schemaFailure(ctx))
      if (ctx.signal?.aborted) return report(logger, capability.id, ctx, {}, timeoutFailure(ctx))
      if (!ctx.dryRun && !ctx.idempotencyKey) return report(logger, capability.id, ctx, {}, keyFailure())
      const sourceGate = await confine(parsed.data.source, roots)
      const destGate = await confine(parsed.data.dest, roots)
      if (!sourceGate.ok || !destGate.ok) {
        return report(logger, capability.id, ctx, {}, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: OUTSIDE_ROOT,
        }))
      }
      const media = { ...parsed.data, source: sourceGate.path, dest: destGate.path }
      const stamp = fingerprint(media)
      const hit = lookup(cache, ctx, stamp)
      if (hit === 'conflict') {
        return report(logger, capability.id, ctx, {}, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'idempotency key was already used with different arguments',
        }))
      }
      if (hit !== 'miss') return hit
      const meta = { mode: media.mode, from: media.from, container: media.container }
      if (!extensionMatches(media.source, media.from) || !extensionMatches(media.dest, media.container)) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_UNSUPPORTED',
          explanation: 'the path extension does not match the requested format',
        }))
      }
      const readable = await requireFile(media.source, roots)
      const parent = await requireDir(path.dirname(media.dest), roots)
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
      const argv = buildFfmpegArgs(media)
      const state = await outputState(media.dest)
      if (state === 'blocked') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the output path cannot be replaced',
        }))
      }
      const result = await writeOutput({
        ctx,
        roots,
        parentDir: path.dirname(media.dest),
        output: media.dest,
        before: { output_exists: state === 'file' },
        preview: { ...meta, source: media.source, dest: media.dest, argv },
        liveAfter: { ...meta, source: media.source, dest: media.dest },
        apply: (signal) => adapter.run(argv, signal),
      })
      return store(cache, ctx, stamp, report(logger, capability.id, ctx, meta, result))
    },
  })
}
