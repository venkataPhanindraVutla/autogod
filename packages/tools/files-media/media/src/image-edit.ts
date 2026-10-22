import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import { undoJournal } from '../../convert/src/journal.js'
import { appliedResult, failedResult } from '../../convert/src/result.js'
import { writeOutput } from '../../convert/src/support.js'
import { defineMediaTool } from './common.js'
import type { Logger, ToolResult } from './common.js'
import { createSpawnExecutor } from './executor.js'
import type { CommandExecutor } from './executor.js'
import { checkOutput, confined, freeSibling, requireReadableFile, requireWritableDir } from './paths.js'
import { IMAGE_EXTENSIONS, ImageEditArgsSchema } from './schema.js'
import type { ImageOp } from './schema.js'

/**
 * media.image.edit: crop, rotate, resize, flip and a grayscale filter through `sips` (rung T0).
 * The argv is built from enums and integers only; the sole file-system text is a confined,
 * absolute path placed after the options. The operations are replayed on the source dimensions
 * here first, so the dry run states the exact output size and the live run is checked against it.
 */
const GRAY_PROFILE = '/System/Library/ColorSync/Profiles/Generic Gray Profile.icc'
const FORMAT: Record<string, string> = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.tif': 'tiff', '.tiff': 'tiff', '.bmp': 'bmp', '.gif': 'gif' }

export interface Dimensions {
  width: number
  height: number
}

export interface ImageEditDeps {
  executor?: CommandExecutor
  logger?: Logger
  roots?: readonly string[]
}

function extensionOf(file: string): string {
  return path.extname(file).toLowerCase()
}

export function planOperations(start: Dimensions, ops: readonly ImageOp[]): { argv: string[]; end: Dimensions } {
  let { width, height } = start
  const argv: string[] = []
  for (const op of ops) {
    switch (op.op) {
      case 'crop': {
        const x = op.x ?? 0
        const y = op.y ?? 0
        if (x + op.width > width || y + op.height > height) {
          throw new OmnisError('E_UNSUPPORTED', 'the crop rectangle is outside the image')
        }
        argv.push('-c', String(op.height), String(op.width), '--cropOffset', String(y), String(x))
        width = op.width
        height = op.height
        break
      }
      case 'rotate':
        argv.push('-r', String(op.degrees))
        if (op.degrees !== 180) [width, height] = [height, width]
        break
      case 'resize': {
        if (op.width === undefined && op.height === undefined) {
          throw new OmnisError('E_UNSUPPORTED', 'resize needs a width, a height or both')
        }
        if (op.width !== undefined && op.height !== undefined && op.fit === 'force') {
          argv.push('--resampleHeightWidth', String(op.height), String(op.width))
          width = op.width
          height = op.height
        } else if (op.width !== undefined && op.height !== undefined) {
          const scale = Math.min(op.width / width, op.height / height)
          const next = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
          argv.push('--resampleHeightWidth', String(next.height), String(next.width))
          ;({ width, height } = next)
        } else if (op.width !== undefined) {
          const next = Math.max(1, Math.round((height * op.width) / width))
          argv.push('--resampleHeightWidth', String(next), String(op.width))
          ;[width, height] = [op.width, next]
        } else if (op.height !== undefined) {
          const next = Math.max(1, Math.round((width * op.height) / height))
          argv.push('--resampleHeightWidth', String(op.height), String(next))
          ;[width, height] = [next, op.height]
        }
        break
      }
      case 'flip':
        argv.push('-f', op.direction)
        break
      case 'filter':
        argv.push('-m', GRAY_PROFILE)
        break
    }
  }
  return { argv, end: { width, height } }
}

export async function readDimensions(executor: CommandExecutor, file: string, signal: AbortSignal | undefined): Promise<Dimensions> {
  const run = await executor.run({ command: 'sips', args: ['-g', 'pixelWidth', '-g', 'pixelHeight', file], signal })
  const width = /pixelWidth:\s*(\d+)/.exec(run.stdout)?.[1]
  const height = /pixelHeight:\s*(\d+)/.exec(run.stdout)?.[1]
  if (run.status !== 0 || !width || !height) {
    throw new OmnisError('E_UNSUPPORTED', 'the image size could not be read: the file is not an image sips understands')
  }
  return { width: Number(width), height: Number(height) }
}

export function createImageEditTool(deps: ImageEditDeps = {}) {
  const executor = deps.executor ?? createSpawnExecutor()
  const roots = deps.roots ?? []
  return defineMediaTool({
    id: 'media.image.edit',
    description:
      'Crop, rotate, resize, flip or grayscale an image under a granted root with sips. Writes a new file by default; overwrite needs overwrite true and keeps a versioned copy.',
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
      await requireReadableFile(source, roots)
      await requireWritableDir(path.dirname(dest), roots)
      const replaces = await checkOutput(dest, source, args.overwrite)

      const start = await readDimensions(executor, source, ctx.signal)
      const { argv: operations, end } = planOperations(start, args.operations)
      const format = FORMAT[destExt] !== FORMAT[sourceExt] ? ['-s', 'format', FORMAT[destExt] as string] : []
      const argv = [...operations, ...format, source, '--out', dest]
      const before = { source, width: start.width, height: start.height, output_exists: replaces }
      const planned = { source, dest, width: end.width, height: end.height, overwrite: replaces }

      const written = await writeOutput({
        ctx,
        roots,
        parentDir: path.dirname(dest),
        output: dest,
        before,
        preview: { ...planned, argv },
        liveAfter: planned,
        async apply(signal) {
          const run = await executor.run({ command: 'sips', args: argv, signal })
          if (run.status !== 0) throw new OmnisError('E_UNSUPPORTED', 'sips could not apply the edit')
        },
      })
      if (!written.ok || ctx.dryRun) return written

      // Read the result back from the file, not from the plan.
      const actual = await readDimensions(executor, dest, ctx.signal).catch(() => null)
      if (!actual || actual.width !== end.width || actual.height !== end.height) {
        if (written.undo_handle) await undoJournal(written.undo_handle)
        return failedResult({
          dryRun: false,
          code: 'E_UNSUPPORTED',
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
