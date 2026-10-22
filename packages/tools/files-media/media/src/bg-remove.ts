import { stat } from 'node:fs/promises'
import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import { undoJournal } from '../../convert/src/journal.js'
import { writeOutput } from '../../convert/src/support.js'
import { defineMediaTool } from './common.js'
import type { Logger, ToolResult } from './common.js'
import type { HelperClient } from './helper-client.js'
import { checkOutput, confined, freeSibling, requireReadableFile, requireWritableDir } from './paths.js'
import { IMAGE_EXTENSIONS, RemoveBackgroundArgsSchema } from './schema.js'

/**
 * media.image.remove_background: Vision's foreground-instance mask, run by the macOS helper in
 * process. This module reaches nothing but that helper: no network client is imported, no URL is
 * built and no process other than the helper is started, so there is no fallback to a hosted
 * service when the local path fails. macOS older than 14, an image with no subject, or a helper
 * failure is E_UNSUPPORTED. The output is always a PNG with an alpha channel.
 */
export interface RemoveBackgroundDeps {
  helper: HelperClient
  logger?: Logger
  roots?: readonly string[]
}

export function createRemoveBackgroundTool(deps: RemoveBackgroundDeps) {
  const roots = deps.roots ?? []
  return defineMediaTool({
    id: 'media.image.remove_background',
    description:
      'Cut the foreground subject out of an image on this machine (Apple Vision, macOS 14 or later) and write a PNG with transparency. Never uses the network.',
    tier: 1,
    rungs: ['T0'],
    mutating: true,
    escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    schema: RemoveBackgroundArgsSchema,
    logger: deps.logger,
    async run(args, ctx): Promise<ToolResult> {
      const source = await confined(args.source, roots)
      if (!IMAGE_EXTENSIONS.includes(path.extname(source).toLowerCase() as (typeof IMAGE_EXTENSIONS)[number])) {
        throw new OmnisError('E_UNSUPPORTED', 'the source is not a png, jpeg, tiff, bmp or gif image')
      }
      const dest = args.dest ? await confined(args.dest, roots) : await freeSibling(source, '-cutout', '.png')
      if (path.extname(dest).toLowerCase() !== '.png') {
        throw new OmnisError('E_UNSUPPORTED', 'the cut-out is written as PNG: the output path must end in .png')
      }
      await requireReadableFile(source, roots)
      await requireWritableDir(path.dirname(dest), roots)
      const replaces = await checkOutput(dest, source, args.overwrite)
      const before = { source, output_exists: replaces }

      const ask = async (dryRun: boolean, signal: AbortSignal | undefined): Promise<Record<string, unknown>> => {
        const reply = await deps.helper.call('vision.background.remove', { source, dest }, { dryRun, signal })
        if (!reply.ok) {
          const code = reply.error?.code === 'E_DENIED' ? 'E_DENIED' : 'E_UNSUPPORTED'
          throw new OmnisError(code, reply.error?.explanation ?? 'background removal failed')
        }
        return (reply.after ?? {}) as Record<string, unknown>
      }

      if (ctx.dryRun) {
        // The helper checks the macOS version and the framework; it writes nothing on a dry run.
        const plan = await ask(true, ctx.signal)
        return writeOutput({
          ctx,
          roots,
          parentDir: path.dirname(dest),
          output: dest,
          before,
          preview: { source, dest, engine: plan.engine ?? 'vision', format: 'png', has_alpha: true },
          liveAfter: null,
          apply: async () => undefined,
        })
      }
      let facts: Record<string, unknown> = {}
      const result = await writeOutput({
        ctx,
        roots,
        parentDir: path.dirname(dest),
        output: dest,
        before,
        preview: null,
        liveAfter: null,
        async apply(signal) {
          facts = await ask(false, signal)
        },
      })
      if (!result.ok) return result
      // Read back: the file must exist and hold bytes before the result calls it done.
      const info = await stat(dest).catch(() => null)
      if (!info || info.size === 0) {
        if (result.undo_handle) await undoJournal(result.undo_handle)
        throw new OmnisError('E_UNSUPPORTED', 'the helper reported success but wrote no image')
      }
      return {
        ...result,
        after: {
          source,
          dest,
          format: 'png',
          has_alpha: facts.has_alpha === true,
          width: facts.width ?? null,
          height: facts.height ?? null,
          bytes: info.size,
          engine: facts.engine ?? 'vision',
        },
      }
    },
  })
}
