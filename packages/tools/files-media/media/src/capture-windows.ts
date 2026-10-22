import { stat } from 'node:fs/promises'
import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import type { ToolContext } from '../../../../shared/src/index.js'
import { undoJournal } from '../../convert/src/journal.js'
import { appliedResult } from '../../convert/src/result.js'
import { writeOutput } from '../../convert/src/support.js'
import type { ToolResult } from './common.js'
import type { HelperClient, HelperReply } from './helper-client.js'
import type { CaptureArgs } from './schema.js'

/**
 * media.screen.capture on Windows: the native helper's `screen.capture` (ADR-0010 §7). The helper
 * captures the desktop and writes a PNG to `dest`, or puts the image on the clipboard. The string
 * params carry enums, integers and one confined path; nothing is parsed by a shell. A recording is
 * a separate capability and stays unsupported here.
 */
export function captureParams(args: CaptureArgs, dest: string | null): Record<string, string> {
  const params: Record<string, string> = { mode: args.mode, target: dest === null ? 'clipboard' : 'file' }
  if (args.mode === 'window' && args.window_id !== undefined) params.window_id = String(args.window_id)
  if (args.mode === 'region' && args.region) {
    params.x = String(args.region.x)
    params.y = String(args.region.y)
    params.width = String(args.region.width)
    params.height = String(args.region.height)
  }
  if (dest !== null) params.dest = dest
  return params
}

/** A helper reply that is not ok becomes the OmnisError the tool wrapper turns into a typed failure. */
export function requireOk(reply: HelperReply): HelperReply {
  if (reply.ok) return reply
  const code = reply.error?.code
  const known = code === 'E_DENIED' || code === 'E_TIMEOUT' || code === 'E_PARTIAL' ? code : 'E_UNSUPPORTED'
  throw new OmnisError(known, reply.error?.explanation ?? 'the native helper did not capture the screen')
}

export async function captureOnWindows(options: {
  args: CaptureArgs
  dest: string | null
  helper: HelperClient
  ctx: ToolContext
  roots: readonly string[]
}): Promise<ToolResult> {
  const { args, dest, helper, ctx, roots } = options
  if (dest !== null && path.extname(dest).toLowerCase() !== '.png') {
    throw new OmnisError('E_UNSUPPORTED', 'a Windows capture file must end in .png: the helper writes png only')
  }
  const params = captureParams(args, dest)
  if (dest === null) {
    if (ctx.dryRun) {
      return appliedResult({
        dryRun: true,
        before: { target: 'clipboard' },
        after: { target: 'clipboard', mode: args.mode, params },
        undo: null,
        reason: 'a dry run applies nothing',
      })
    }
    const reply = requireOk(await helper.call('screen.capture', params, { dryRun: false, signal: ctx.signal }))
    if ((reply.after as { clipboard_has_image?: unknown } | null)?.clipboard_has_image !== true) {
      throw new OmnisError('E_UNSUPPORTED', 'the clipboard does not hold an image after the capture')
    }
    return appliedResult({
      dryRun: false,
      before: { target: 'clipboard' },
      after: { target: 'clipboard', mode: args.mode, clipboard_has_image: true },
      undo: null,
      reason: 'the previous clipboard contents are not retained, so the capture cannot be undone',
    })
  }
  const written = await writeOutput({
    ctx,
    roots,
    parentDir: path.dirname(dest),
    output: dest,
    before: { output_exists: false },
    preview: { target: 'file', mode: args.mode, dest, params },
    liveAfter: null,
    async apply(signal) {
      requireOk(await helper.call('screen.capture', params, { dryRun: false, signal }))
    },
  })
  if (!written.ok || ctx.dryRun) return written
  const info = await stat(dest).catch(() => null)
  if (!info || info.size === 0) {
    if (written.undo_handle) await undoJournal(written.undo_handle)
    throw new OmnisError('E_UNSUPPORTED', 'the native helper reported success but wrote no image')
  }
  return { ...written, after: { target: 'file', mode: args.mode, dest, bytes: info.size } }
}
