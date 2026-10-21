import path from 'node:path'
import { CapabilitySchema } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool } from '../../../../shared/src/index.js'
import type { Logger } from '../../../../shared/src/index.js'
import { failedResult } from './result.js'
import { buildMagickArgv, buildVipsArgv, isLossy } from './image-args.js'
import { ImageArgsSchema, extensionMatches } from './schema.js'
import { createSpawnImageAdapter } from './spawn.js'
import type { ImageAdapter } from './spawn.js'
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

const IDEMPOTENCY = 'files.convert.image'

export function createConvertImageTool(options?: {
  adapter?: ImageAdapter
  logger?: Logger
  roots?: readonly string[]
}) {
  const capability = CapabilitySchema.parse({
    id: 'files.convert.image',
    tier: 1,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: IDEMPOTENCY,
    tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
  })
  const adapter = options?.adapter ?? createSpawnImageAdapter()
  const logger = options?.logger ?? createLogger()
  const roots = options?.roots ?? []
  const cache = new Map<string, CacheEntry>()
  return defineTool({
    id: capability.id,
    description:
      'Convert png, jpeg, webp, tiff, and bmp with optional resize and quality. SVG is accepted as an input only.',
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? IDEMPOTENCY,
    tier_escalation: capability.tier_escalation,
    args: {
      parse(input: unknown) {
        return ImageArgsSchema.parse(input)
      },
      toJSONSchema() {
        return ImageArgsSchema.toJSONSchema() as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      const parsed = ImageArgsSchema.safeParse(args)
      if (!parsed.success) return report(logger, capability.id, ctx, {}, schemaFailure(ctx))
      if (ctx.signal?.aborted) return report(logger, capability.id, ctx, {}, timeoutFailure(ctx))
      if (!ctx.dryRun && !ctx.idempotencyKey) return report(logger, capability.id, ctx, {}, keyFailure())
      const meta = { from: parsed.data.from, to: parsed.data.to }
      const unsupported = imageBlock(parsed.data)
      if (unsupported) return report(logger, capability.id, ctx, meta, failedResult({ dryRun: ctx.dryRun, ...unsupported }))
      const sourceGate = await confine(parsed.data.source, roots)
      const destGate = await confine(parsed.data.dest, roots)
      if (!sourceGate.ok || !destGate.ok) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: OUTSIDE_ROOT,
        }))
      }
      const image = { ...parsed.data, source: sourceGate.path, dest: destGate.path }
      const stamp = fingerprint(image)
      const hit = lookup(cache, ctx, stamp)
      if (hit === 'conflict') {
        return report(logger, capability.id, ctx, {}, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'idempotency key was already used with different arguments',
        }))
      }
      if (hit !== 'miss') return hit
      if (!extensionMatches(image.source, image.from) || !extensionMatches(image.dest, image.to)) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_UNSUPPORTED',
          explanation: 'the path extension does not match the requested format',
        }))
      }
      const readable = await requireFile(image.source, roots)
      const parent = await requireDir(path.dirname(image.dest), roots)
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
      const vips = await adapter.available('vips', ctx.signal)
      const engine = vips ? 'vips' : (await adapter.available('magick', ctx.signal)) ? 'magick' : null
      if (!engine) {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_UNSUPPORTED',
          explanation: 'libvips and ImageMagick are not installed',
        }))
      }
      const argv = engine === 'vips' ? buildVipsArgv(image) : buildMagickArgv(image)
      const state = await outputState(image.dest)
      if (state === 'blocked') {
        return report(logger, capability.id, ctx, meta, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the output path cannot be replaced',
        }))
      }
      const fields = { ...meta, engine }
      const result = await writeOutput({
        ctx,
        roots,
        parentDir: path.dirname(image.dest),
        output: image.dest,
        before: { output_exists: state === 'file' },
        preview: { ...fields, source: image.source, dest: image.dest, argv },
        liveAfter: { ...fields, source: image.source, dest: image.dest },
        apply: (signal) => adapter.run(engine, argv, signal),
      })
      return store(cache, ctx, stamp, report(logger, capability.id, ctx, fields, result))
    },
  })
}

function imageBlock(image: { to: string; lossless?: boolean; quality?: number }): { ok: false; code: 'E_UNSUPPORTED'; explanation: string } | null {
  if (image.to === 'svg') {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'writing SVG is unsupported' }
  }
  if (image.lossless === true && (image.to === 'jpg' || image.to === 'jpeg')) {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'jpeg cannot be written losslessly' }
  }
  if (image.lossless === true && image.quality !== undefined) {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'lossless and quality cannot both be set' }
  }
  if (image.quality !== undefined && !isLossy(image.to)) {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'quality applies to jpeg and webp only' }
  }
  return null
}
