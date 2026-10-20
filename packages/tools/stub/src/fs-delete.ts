import { lstat } from 'node:fs/promises'
import { createLogger } from '@omnis/shared'
import { defineStubTool, logOutcome, toolFailure, toolResult, type StubDeps } from './define.js'
import { aborted, errnoCode, isAbsoluteFilePath, pathArgs } from './path-args.js'

const UNDO = 'stub fs-delete never applies a delete, so there is nothing to undo'

export function createFsDeleteTool(deps?: StubDeps) {
  const logger = deps?.logger ?? createLogger()
  return defineStubTool({
    id: 'stub.fs_delete',
    description: 'Preview a delete. This stub never removes a file.',
    tier: 3,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: 'stub.fs_delete:declared',
    args: pathArgs('stub.fs_delete'),
    async run(args, ctx) {
      const { path: filePath } = args as { path: string }
      // Live and dry calls both return a preview. This handler never unlinks.
      if (aborted(ctx.signal)) {
        logOutcome(logger, 'stub.fs_delete', false, 'E_UNSUPPORTED')
        return toolFailure(true, 'E_UNSUPPORTED', 'stub.fs_delete was aborted before the preview finished', UNDO)
      }
      if (!isAbsoluteFilePath(filePath)) {
        logOutcome(logger, 'stub.fs_delete', false, 'E_DENIED')
        return toolFailure(true, 'E_DENIED', 'stub.fs_delete accepts only an absolute path', UNDO)
      }
      let exists = false
      try {
        await lstat(filePath)
        exists = true
      } catch (error) {
        const code = errnoCode(error)
        if (code === 'ENOENT') {
          exists = false
        } else if (code === 'EACCES' || code === 'EPERM') {
          logOutcome(logger, 'stub.fs_delete', false, 'E_DENIED')
          return toolFailure(true, 'E_DENIED', 'stub.fs_delete was denied permission to inspect the path', UNDO)
        } else {
          logOutcome(logger, 'stub.fs_delete', false, 'E_UNSUPPORTED')
          return toolFailure(true, 'E_UNSUPPORTED', 'stub.fs_delete could not inspect the path', UNDO)
        }
      }
      logOutcome(logger, 'stub.fs_delete', true)
      return toolResult({
        ok: true,
        dry_run: true,
        before: { path: filePath, exists },
        after: { path: filePath, exists: false },
        undo_handle: null,
        undo_unavailable_reason: UNDO,
      })
    },
  })
}

export const fsDeleteTool = createFsDeleteTool()
