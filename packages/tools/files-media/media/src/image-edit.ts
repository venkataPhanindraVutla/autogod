import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import { undoJournal } from '../../convert/src/journal.js'
import { appliedResult, failedResult } from '../../convert/src/result.js'
import { writeOutput } from '../../convert/src/support.js'
import { defineMediaTool } from './common.js'
import type { Logger, ToolResult } from './common.js'
import { createSharpEngine } from './sharp-engine.js'
import type { Dimensions, ImageEngine, PlannedOp } from './sharp-engine.js'
import { checkOutput, confined, freeSibling, requireReadableFile, requireWritableDir } from './paths.js'
import { IMAGE_EXTENSIONS, ImageEditArgsSchema } from './schema.js'
import type { ImageOp } from './schema.js'

/**
 * media.image.edit: crop, rotate, resize, flip and a grayscale filter through an image engine
 * (`sharp`/libvips on every OS, rung T0; it replaced `sips`, ADR-0010 §7). The operations are
 * replayed on the source dimensions here first, so the dry run states the exact output size and
 * the live run is checked against it. The sole file-system text is a confined, absolute path.
 */
const FORMAT: Record<string, string> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.tif': 'tiff', '.tiff': 'tiff', '.bmp': 'bmp', '.gif': 'gif' }

/** The engine reads and writes the formats below; libvips has no BMP codec in the prebuilt binaries. */
const ENGINE_EXTENSIONS: readonly string[] = ['.png', '.jpg', '.jpeg', '.tif', '.tiff', '.gif']

export type { Dimensions } from './sharp-engine.js'

export interface ImageEditDeps {
  engine?: ImageEngine
  logger?: Logger
  roots?: readonly string[]
}

function extensionOf(file: string): string {
  return path.extname(file).toLowerCase()
}

export function planOperations(start: Dimensions, ops: readonly ImageOp[]): { plan: PlannedOp[]; end: Dimensions } {
  let { width, height } = start
  const plan: PlannedOp[] = []
  for (const op of ops) {
    switch (op.op) {
      case 'crop': {
        const x = op.x ?? 0
        const y = op.y ?? 0
        if (x + op.width > width || y + op.height > height) {
          throw new OmnisError('E_UNSUPPORTED', 'the crop rectangle is outside the image')
        }
        plan.push({ op: 'crop', left: x, top: y, width: op.width, height: op.height })
        width = op.width
        height = op.height
        break
      }
      case 'rotate':
        plan.push({ op: 'rotate', degrees: op.degrees })
        if (op.degrees !== 180) [width, height] = [height, width]
        break
      case 'resize': {
        if (op.width === undefined && op.height === undefined) {
          throw new OmnisError('E_UNSUPPORTED', 'resize needs a width, a height or both')
        }
        if (op.width !== undefined && op.height !== undefined && op.fit === 'force') {
          plan.push({ op: 'resize', width: op.width, height: op.height })
          width = op.width
          height = op.height
        } else if (op.width !== undefined && op.height !== undefined) {
          const scale = Math.min(op.width / width, op.height / height)
          const next = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
          plan.push({ op: 'resize', width: next.width, height: next.height })
          ;({ width, height } = next)
        } else if (op.width !== undefined) {
          const next = Math.max(1, Math.round((height * op.width) / width))
          plan.push({ op: 'resize', width: op.width, height: next })
          ;[width, height] = [op.width, next]
        } else if (op.height !== undefined) {
          const next = Math.max(1, Math.round((width * op.height) / height))
          plan.push({ op: 'resize', width: next, height: op.height })
          ;[width, height] = [next, op.height]
        }
        break
      }
      case 'flip':
        plan.push({ op: 'flip', direction: op.direction })
        break
      case 'filter':
        plan.push({ op: 'grayscale' })
        break
    }
  }
  return { plan, end: { width, height } }
}

export function createImageEditTool(deps: ImageEditDeps = {}) {
  const engine = deps.engine ?? createSharpEngine()
  const roots = deps.roots ?? []
  return defineMediaTool({
    id: 'media.image.edit',
    description:
      'Crop, rotate, resize, flip or grayscale an image under a granted root with the sharp image engine. Writes a new file by default; overwrite needs overwrite true and keeps a versioned copy.',
    tier: 1,
    rungs: ['T0'],
    mutating: true,
    escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    schema: ImageEditArgsSchema,
    logger: deps.logger,
    async run(args, ctx): Promise<ToolResult> {
      const source = await confined(args.source, roots)
      const sourceExt = extensionOf(source)
      if (!IMAGE_EXTENSIONS.includes(sourceExt as (typeof IMAGE_EXTENSIONS)[number])) {
        throw new OmnisError('E_UNSUPPORTED', 'the source is not a png, jpeg, tiff, bmp or gif image')
      }
      const dest = args.dest ? await confined(args.dest, roots) : await freeSibling(source, '-edited', sourceExt)
      const destExt = extensionOf(dest)
      if (!IMAGE_EXTENSIONS.includes(destExt as (typeof IMAGE_EXTENSIONS)[number])) {
        throw new OmnisError('E_UNSUPPORTED', 'the output must be a png, jpeg, tiff, bmp or gif path')
      }
      if (!ENGINE_EXTENSIONS.includes(sourceExt) || !ENGINE_EXTENSIONS.includes(destExt)) {
        throw new OmnisError('E_UNSUPPORTED', 'the image engine cannot read or write bmp files: use png, jpeg, tiff or gif')
      }
      await requireReadableFile(source, roots)
      await requireWritableDir(path.dirname(dest), roots)
      const replaces = await checkOutput(dest, source, args.overwrite)

      const start = await engine.read(source, ctx.signal)
      const { plan, end } = planOperations(start, args.operations)
      const format = FORMAT[destExt] as string
      const before = { source, width: start.width, height: start.height, output_exists: replaces }
      const planned = { source, dest, width: end.width, height: end.height, overwrite: replaces }

      const written = await writeOutput({
        ctx,
        roots,
        parentDir: path.dirname(dest),
        output: dest,
        before,
        preview: { ...planned, operations: plan },
        liveAfter: planned,
        async apply(signal) {
          await engine.apply({ source, dest, ops: plan, format, signal })
        },
      })
      if (!written.ok || ctx.dryRun) return written

      // Read the result back from the file, not from the plan.
      const actual = await engine.read(dest, ctx.signal).catch(() => null)
      if (!actual || actual.width !== end.width || actual.height !== end.height) {
        if (written.undo_handle) await undoJournal(written.undo_handle)
        return failedResult({
          dryRun: false,
          code: 'E_PARTIAL',
          explanation: 'the edited file does not have the expected size, so it was removed',
          before,
          reason: 'the unverified output was rolled back',
        })
      }
      return appliedResult({
        dryRun: false,
        before,
        after: { ...planned, width: actual.width, height: actual.height },
        undo: written.undo_handle ?? null,
        reason: 'no output was kept',
      })
    },
  })
}
