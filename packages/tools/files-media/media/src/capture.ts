import { stat } from 'node:fs/promises'
import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import { undoJournal } from '../../convert/src/journal.js'
import { appliedResult } from '../../convert/src/result.js'
import { writeOutput } from '../../convert/src/support.js'
import { defineMediaTool } from './common.js'
import type { Logger, ToolResult } from './common.js'
import { currentPlatform } from '../../../../shared/src/platform/index.js'
import type { PlatformOs } from '../../../../shared/src/platform/index.js'
import { createSpawnExecutor } from './executor.js'
import type { CommandExecutor } from './executor.js'
import { captureOnWindows } from './capture-windows.js'
import type { HelperClient } from './helper-client.js'
import { checkOutput, confined, requireWritableDir } from './paths.js'
import { requireScreenRecording } from './permissions.js'
import { CaptureArgsSchema } from './schema.js'
import type { CaptureArgs } from './schema.js'

/**
 * media.screen.capture through `screencapture` (rung T0). Screen Recording is probed through the
 * helper first, on a dry run as well, because a capture without the grant is not an error from
 * screencapture: it silently returns the desktop picture with other apps' windows missing. A
 * refusal names the permission. The argv holds enums and integers plus one confined path.
 */
const TYPES: Record<string, string> = { '.png': 'png', '.jpg': 'jpg', '.jpeg': 'jpg' }

export interface CaptureDeps {
  helper: HelperClient
  /** Test seam: the OS to behave as. Default: the running one. */
  os?: PlatformOs
  executor?: CommandExecutor
  logger?: Logger
  roots?: readonly string[]
}

export function captureArgv(args: CaptureArgs, dest: string | null): string[] {
  const argv = ['-x']
  if (args.mode === 'window') argv.push('-o', '-l', String(args.window_id))
  if (args.mode === 'region' && args.region) {
    argv.push('-R', `${args.region.x},${args.region.y},${args.region.width},${args.region.height}`)
  }
  if (dest === null) argv.push('-c')
  else argv.push('-t', TYPES[path.extname(dest).toLowerCase()] ?? 'png', dest)
  return argv
}

async function clipboardHasImage(executor: CommandExecutor, signal: AbortSignal | undefined): Promise<boolean> {
  const run = await executor.run({ command: 'osascript', args: ['-e', 'clipboard info'], signal })
  return run.status === 0 && /PNGf|TIFF|JPEG/.test(run.stdout)
}

export function createCaptureTool(deps: CaptureDeps) {
  const executor = deps.executor ?? createSpawnExecutor()
  const roots = deps.roots ?? []
  return defineMediaTool({
    id: 'media.screen.capture',
    description:
      'Capture the full screen, one window or a region to a png/jpg file under a granted root or to the clipboard. Needs Screen Recording permission on macOS; Windows captures through the native helper.',
    tier: 1,
    rungs: ['T0'],
    mutating: true,
    escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    schema: CaptureArgsSchema,
    logger: deps.logger,
    async run(args, ctx): Promise<ToolResult> {
      const os = deps.os ?? currentPlatform().os
      if (os === 'linux') {
        throw new OmnisError(
          'E_UNSUPPORTED',
          'screen capture on Linux needs the xdg-desktop-portal Screenshot method of the native helper, which is not available yet',
        )
      }
      if (os !== 'darwin' && os !== 'win32') throw new OmnisError('E_UNSUPPORTED', 'screen capture is not available on this system yet')
      let dest: string | null = null
      if (args.target === 'file' && args.dest) {
        dest = await confined(args.dest, roots)
        if (!(path.extname(dest).toLowerCase() in TYPES)) {
          throw new OmnisError('E_UNSUPPORTED', 'a capture file must end in .png or .jpg')
        }
        await requireWritableDir(path.dirname(dest), roots)
        await checkOutput(dest, '', false)
      }
      // Windows has no screen-recording grant to probe: the helper captures the desktop directly.
      if (os === 'win32') return captureOnWindows({ args, dest, helper: deps.helper, ctx, roots })
      await requireScreenRecording(deps.helper, ctx.signal)
      const argv = captureArgv(args, dest)

      if (dest === null) {
        const had = await clipboardHasImage(executor, ctx.signal)
        if (ctx.dryRun) {
          return appliedResult({
            dryRun: true,
            before: { clipboard_has_image: had },
            after: { target: 'clipboard', mode: args.mode, argv },
            undo: null,
            reason: 'a dry run applies nothing',
          })
        }
        const run = await executor.run({ command: 'screencapture', args: argv, signal: ctx.signal })
        if (run.status !== 0) throw new OmnisError('E_UNSUPPORTED', 'screencapture did not capture the screen')
        if (!(await clipboardHasImage(executor, ctx.signal))) {
          throw new OmnisError('E_UNSUPPORTED', 'the clipboard does not hold an image after the capture')
        }
        return appliedResult({
          dryRun: false,
          before: { clipboard_has_image: had },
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
        preview: { target: 'file', mode: args.mode, dest, argv },
        liveAfter: null,
        async apply(signal) {
          const run = await executor.run({ command: 'screencapture', args: argv, signal })
          if (run.status !== 0) throw new OmnisError('E_UNSUPPORTED', 'screencapture did not capture the screen')
        },
      })
      if (!written.ok || ctx.dryRun) return written
      const info = await stat(dest).catch(() => null)
      if (!info || info.size === 0) {
        if (written.undo_handle) await undoJournal(written.undo_handle)
        throw new OmnisError('E_UNSUPPORTED', 'screencapture reported success but wrote no image')
      }
      return { ...written, after: { target: 'file', mode: args.mode, dest, bytes: info.size } }
    },
  })
}
