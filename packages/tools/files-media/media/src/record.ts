import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { OmnisError, createId } from '../../../../shared/src/index.js'
import { commitJournal, openJournal, rememberNew, rollbackJournal } from '../../convert/src/journal.js'
import { appliedResult } from '../../convert/src/result.js'
import { currentPlatform } from '../../../../shared/src/platform/index.js'
import type { PlatformOs } from '../../../../shared/src/platform/index.js'
import { defineMediaTool } from './common.js'
import type { Logger, ToolResult } from './common.js'
import type { HelperClient } from './helper-client.js'
import { checkOutput, confined, requireWritableDir } from './paths.js'
import { requireScreenRecording } from './permissions.js'
import { RecordArgsSchema } from './schema.js'

/**
 * media.screen.record: `screencapture -v -V <seconds>` writes a .mov and stops itself at the cap
 * (300 s at most); `stop` sends SIGINT, which makes screencapture finalize the file. Tier 2: it
 * records everything on screen, although nothing is broadcast, so `media_capture_on` does not
 * apply (ADR-0007). System audio is not captured in this rung: screencapture cannot record it,
 * and ScreenCaptureKit would be a separate helper capability. Asking for it is E_UNSUPPORTED.
 * One recording runs at a time; the output must be new and under a granted root, and the undo
 * handle deletes it.
 */
export interface RecordingHandle {
  /** Resolves when the process has exited, with its status; rejects if it could not start. */
  exited: Promise<number | null>
  /** SIGINT: screencapture finalizes the movie, then exits. */
  stop(): void
}

export interface RecorderAdapter {
  start(argv: readonly string[]): RecordingHandle
}

export function createSpawnRecorder(): RecorderAdapter {
  return {
    start(argv) {
      const child = spawn('screencapture', [...argv], { shell: false, stdio: 'ignore' })
      const exited = new Promise<number | null>((resolve, reject) => {
        child.on('error', (error: NodeJS.ErrnoException) =>
          reject(new OmnisError('E_UNSUPPORTED', error.code === 'ENOENT' ? 'screencapture is not installed' : 'screencapture could not be started')),
        )
        child.on('close', (status) => resolve(status))
      })
      exited.catch(() => undefined)
      return { exited, stop: () => void child.kill('SIGINT') }
    },
  }
}

export interface RecordDeps {
  /** Test seam: the OS to behave as. Default: the running one. */
  os?: PlatformOs
  helper: HelperClient
  recorder?: RecorderAdapter
  logger?: Logger
  roots?: readonly string[]
  /** How long a fresh recording must stay alive before start reports success. */
  settleMs?: number
  /** How long stop waits for the movie to be finalized. */
  stopTimeoutMs?: number
}

interface Session {
  dest: string
  handle: RecordingHandle
  undo: string
}

const timeout = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms))

export function createRecordTool(deps: RecordDeps) {
  const roots = deps.roots ?? []
  const recorder = deps.recorder ?? createSpawnRecorder()
  const settleMs = deps.settleMs ?? 800
  const stopTimeoutMs = deps.stopTimeoutMs ?? 10_000
  const sessions = new Map<string, Session>()
  return defineMediaTool({
    id: 'media.screen.record',
    description:
      'Start or stop a screen recording (.mov) under a granted root with a duration cap of 300 seconds. Needs Screen Recording permission. System audio is not captured.',
    tier: 2,
    rungs: ['T0'],
    mutating: true,
    escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
    schema: RecordArgsSchema,
    logger: deps.logger,
    async run(args, ctx): Promise<ToolResult> {
      if (args.action === 'stop') {
        const session = sessions.get(args.recording_id)
        if (!session) throw new OmnisError('E_UNSUPPORTED', 'there is no active recording with that id')
        if (ctx.dryRun) {
          return appliedResult({
            dryRun: true,
            before: { recording_id: args.recording_id, dest: session.dest, recording: true },
            after: { recording_id: args.recording_id, recording: false },
            undo: null,
            reason: 'a dry run applies nothing',
          })
        }
        session.handle.stop()
        const finished = await Promise.race([session.handle.exited.then(() => true, () => true), timeout(stopTimeoutMs, false)])
        if (!finished) throw new OmnisError('E_TIMEOUT', 'the recording did not finish in time')
        sessions.delete(args.recording_id)
        const info = await stat(session.dest).catch(() => null)
        if (!info || info.size === 0) throw new OmnisError('E_UNSUPPORTED', 'the recording stopped but no movie was written')
        return appliedResult({
          dryRun: false,
          before: { recording_id: args.recording_id, recording: true },
          after: { recording_id: args.recording_id, recording: false, dest: session.dest, bytes: info.size },
          undo: session.undo,
        })
      }

      const os = deps.os ?? currentPlatform().os
      if (os !== 'darwin') {
        throw new OmnisError(
          'E_UNSUPPORTED',
          os === 'linux'
            ? 'screen recording is not available on Linux yet: it needs a portal ScreenCast session, which the native helper does not provide'
            : 'screen recording is not available on this system yet',
        )
      }
      if (args.system_audio === true) {
        throw new OmnisError(
          'E_UNSUPPORTED',
          'system audio capture is not supported in this rung: screencapture cannot record it (ScreenCaptureKit would be needed)',
        )
      }
      const dest = await confined(args.dest, roots)
      if (path.extname(dest).toLowerCase() !== '.mov') {
        throw new OmnisError('E_UNSUPPORTED', 'a recording is written as .mov: the output path must end in .mov')
      }
      await requireWritableDir(path.dirname(dest), roots)
      await checkOutput(dest, '', false)
      await requireScreenRecording(deps.helper, ctx.signal)
      if ([...sessions.values()].length > 0) throw new OmnisError('E_DENIED', 'a recording is already running: stop it first')
      const argv = ['-v', '-x', '-V', String(args.duration_seconds), dest]
      if (ctx.dryRun) {
        return appliedResult({
          dryRun: true,
          before: { recording: false },
          after: { recording: true, dest, max_seconds: args.duration_seconds, argv },
          undo: null,
          reason: 'a dry run applies nothing',
        })
      }
      const journal = await openJournal(path.dirname(dest))
      rememberNew(journal, dest)
      const handle = recorder.start(argv)
      const early = await Promise.race([
        handle.exited.then((status) => ({ ended: true as const, status }), (error: unknown) => ({ ended: true as const, error })),
        timeout(settleMs, { ended: false as const }),
      ])
      if (early.ended) {
        await rollbackJournal(journal)
        if ('error' in early && early.error instanceof OmnisError) throw early.error
        throw new OmnisError('E_UNSUPPORTED', 'screencapture stopped at once: check Screen Recording permission and that a display is available')
      }
      const undo = await commitJournal(journal)
      const id = createId('rec')
      sessions.set(id, { dest, handle, undo })
      return appliedResult({
        dryRun: false,
        before: { recording: false },
        after: { recording_id: id, recording: true, dest, max_seconds: args.duration_seconds },
        undo,
      })
    },
  })
}
