import { createLogger, grantRootedArgs, type Logger } from '@omnis/shared'
import { defineStubTool, logOutcome, toolFailure, toolResult, type StubDeps } from './define.js'
import { nodeFs } from './fs-io.js'
import { aborted, errnoCode, isAbsoluteFilePath, pathArgs, readOptions } from './path-args.js'
import { gatePath } from './roots.js'

const UNDO = 'read-only fs-read has nothing to undo'

/**
 * The kit drops an inbound line above 1 MiB. A JSON result has to stay
 * under that, so a larger file is refused before it is read.
 */
const MAX_READ_BYTES = 1_048_576 - 4096

export function createFsReadTool(deps?: StubDeps) {
  const logger = deps?.logger ?? createLogger()
  const fs = deps?.fs ?? nodeFs
  return defineStubTool({
    id: 'stub.fs.read',
    description: 'Read a UTF-8 file. Read-only stub.',
    tier: 0,
    rungs: ['T0'],
    dry_run: false,
    idempotency_key: 'stub.fs.read:declared',
    args: grantRootedArgs(pathArgs('stub.fs.read')),
    async run(args, ctx) {
      const { path: filePath } = args as { path: string }
      // T-025: the roots are the harness grant's; no grant, no roots, so every path is outside.
      const roots = ctx.grant?.roots ?? []
      if (aborted(ctx.signal)) {
        logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs.read was aborted before the read finished', UNDO)
      }
      if (!isAbsoluteFilePath(filePath)) {
        logOutcome(logger, 'stub.fs.read', false, 'E_DENIED')
        return toolFailure(ctx.dryRun, 'E_DENIED', 'stub.fs.read accepts only an absolute path', UNDO)
      }
      const gate = await gatePath(filePath, roots, fs)
      if (gate.status === 'outside') {
        logOutcome(logger, 'stub.fs.read', false, 'E_DENIED')
        return toolFailure(ctx.dryRun, 'E_DENIED', 'stub.fs.read refuses a path outside the granted roots', UNDO)
      }
      if (gate.status === 'denied') {
        logOutcome(logger, 'stub.fs.read', false, 'E_DENIED')
        return toolFailure(ctx.dryRun, 'E_DENIED', 'stub.fs.read was denied permission to read the path', UNDO)
      }
      if (gate.status === 'error') {
        return statFailure(logger, ctx.dryRun, { code: gate.code })
      }
      if (!gate.exists) {
        logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs.read cannot read a path that does not exist', UNDO)
      }
      let size = 0
      try {
        const info = await fs.stat(gate.canonical)
        if (!info.isFile()) {
          logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
          return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs.read reads regular files only', UNDO)
        }
        size = info.size
      } catch (error) {
        return statFailure(logger, ctx.dryRun, error)
      }
      if (size > MAX_READ_BYTES) {
        logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
        return toolFailure(
          ctx.dryRun,
          'E_UNSUPPORTED',
          'stub.fs.read refuses a file that would not fit in one tool result',
          UNDO,
        )
      }
      let bytes: Buffer
      try {
        bytes = await fs.readFile(gate.canonical, readOptions(ctx.signal))
      } catch (error) {
        return statFailure(logger, ctx.dryRun, error)
      }
      if (bytes.includes(0)) {
        logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs.read reads UTF-8 text only', UNDO)
      }
      let text: string
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
        return toolFailure(ctx.dryRun, 'E_UNSUPPORTED', 'stub.fs.read reads UTF-8 text only', UNDO)
      }
      logOutcome(logger, 'stub.fs.read', true)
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
    logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
    return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs.read was aborted before the read finished', UNDO)
  }
  const code = errnoCode(error)
  if (code === 'ENOENT') {
    logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
    return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs.read cannot read a path that does not exist', UNDO)
  }
  if (code === 'EACCES' || code === 'EPERM') {
    logOutcome(logger, 'stub.fs.read', false, 'E_DENIED')
    return toolFailure(dryRun, 'E_DENIED', 'stub.fs.read was denied permission to read the path', UNDO)
  }
  logOutcome(logger, 'stub.fs.read', false, 'E_UNSUPPORTED')
  return toolFailure(dryRun, 'E_UNSUPPORTED', 'stub.fs.read could not read the path', UNDO)
}

export const fsReadTool = createFsReadTool()
