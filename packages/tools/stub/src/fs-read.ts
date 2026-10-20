import { readFile, stat } from 'node:fs/promises'
import { createLogger, type Logger } from '@omnis/shared'
import { defineStubTool, logOutcome, toolFailure, toolResult, type StubDeps } from './define.js'
import { aborted, errnoCode, isAbsoluteFilePath, pathArgs, readOptions } from './path-args.js'

const UNDO = 'read-only fs-read has nothing to undo'

/**
 * The kit drops an inbound line above 1 MiB. A JSON result has to stay
 * under that, so a larger file is refused before it is read.
 */
const MAX_READ_BYTES = 1_048_576 - 4096

export function createFsReadTool(deps?: StubDeps) {
  const logger = deps?.logger ?? createLogger()
  return defineStubTool({
    id: 'stub.fs_read',
    description: 'Read a UTF-8 file. Read-only stub.',
    tier: 0,
    rungs: ['T0'],
    dry_run: false,
    idempotency_key: 'stub.fs_read:declared',
    args: pathArgs('stub.fs_read'),
    async run(args, ctx) {
      const { path: filePath } = args as { path: string }
      if (aborted(ctx.signal)) {
        logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs_read was aborted before the read finished', UNDO)
      }
      if (!isAbsoluteFilePath(filePath)) {
        logOutcome(logger, 'stub.fs_read', false, 'E_DENIED')
        return toolFailure(ctx.dryRun, 'E_DENIED', 'stub.fs_read accepts only an absolute path', UNDO)
      }
      let size = 0
      try {
        const info = await stat(filePath)
        if (!info.isFile()) {
          logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
          return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs_read reads regular files only', UNDO)
        }
        size = info.size
      } catch (error) {
        return statFailure(logger, ctx.dryRun, error)
      }
      if (size > MAX_READ_BYTES) {
        logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
        return toolFailure(
          ctx.dryRun,
          'E_UNSUPPORTED',
          'stub.fs_read refuses a file that would not fit in one tool result',
          UNDO,
        )
      }
      let bytes: Buffer
      try {
        bytes = await readFile(filePath, readOptions(ctx.signal))
      } catch (error) {
        return statFailure(logger, ctx.dryRun, error)
      }
      if (bytes.includes(0)) {
        logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs_read reads UTF-8 text only', UNDO)
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs_read reads UTF-8 text only', UNDO)
      }
      logOutcome(logger, 'stub.fs_read', true)
      return toolResult({
        ok: true,
        dry_run: ctx.dryRun,
        before: null,
        after: { text },
        undo_handle: null,
        undo_unavailable_reason: UNDO,
      })
    },
  })
}

function statFailure(logger: Logger, dryRun: boolean, error: unknown): ReturnType<typeof toolFailure> {
  if (error instanceof Error && error.name === 'AbortError') {
    logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
    return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs_read was aborted before the read finished', UNDO)
  }
  const code = errnoCode(error)
  if (code === 'ENOENT') {
    logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
    return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs_read cannot read a path that does not exist', UNDO)
  }
  if (code === 'EACCES' || code === 'EPERM') {
    logOutcome(logger, 'stub.fs_read', false, 'E_DENIED')
    return toolFailure(dryRun, 'E_DENIED', 'stub.fs_read was denied permission to read the path', UNDO)
  }
  logOutcome(logger, 'stub.fs_read', false, 'E_UNSUPPORTED')
  return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs_read could not read the path', UNDO)
}

export const fsReadTool = createFsReadTool()
