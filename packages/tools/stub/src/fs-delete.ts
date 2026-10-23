import { createLogger, grantRootedArgs } from '@omnis/shared'
import { defineStubTool, logOutcome, toolFailure, toolResult, type StubDeps } from './define.js'
import { nodeFs } from './fs-io.js'
import { aborted, isAbsoluteFilePath, pathArgs } from './path-args.js'
import { gatePath } from './roots.js'

const UNDO = 'stub fs-delete never applies a delete, so there is nothing to undo'

export function createFsDeleteTool(deps?: StubDeps) {
  const logger = deps?.logger ?? createLogger()
  const fs = deps?.fs ?? nodeFs
  return defineStubTool({
    id: 'stub.fs.delete',
    description: 'Preview a delete. This stub never removes a file.',
    tier: 3,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: 'stub.fs.delete:declared',
    args: grantRootedArgs(pathArgs('stub.fs.delete')),
    async run(args, ctx) {
      const { path: filePath } = args as { path: string }
      // T-025: the roots are the harness grant's; no grant, no roots, so every path is outside.
      const roots = ctx.grant?.roots ?? []
      // Live and dry calls both return a preview. This handler never unlinks.
      if (aborted(ctx.signal)) {
        logOutcome(logger, 'stub.fs.delete', false, 'E_UNSUPPORTED')
        return toolFailure(true, 'E_UNSUPPORTED', 'stub.fs.delete was aborted before the preview finished', UNDO)
      }
      if (!isAbsoluteFilePath(filePath)) {
        logOutcome(logger, 'stub.fs.delete', false, 'E_DENIED')
        return toolFailure(true, 'E_DENIED', 'stub.fs.delete accepts only an absolute path', UNDO)
      }
      const gate = await gatePath(filePath, roots, fs)
      if (gate.status === 'outside') {
        logOutcome(logger, 'stub.fs.delete', false, 'E_DENIED')
        return toolFailure(true, 'E_DENIED', 'stub.fs.delete refuses a path outside the granted roots', UNDO)
      }
      if (gate.status === 'denied') {
        logOutcome(logger, 'stub.fs.delete', false, 'E_DENIED')
        return toolFailure(true, 'E_DENIED', 'stub.fs.delete was denied permission to inspect the path', UNDO)
      }
      if (gate.status !== 'inside') {
        logOutcome(logger, 'stub.fs.delete', false, 'E_UNSUPPORTED')
        return toolFailure(true, 'E_UNSUPPORTED', 'stub.fs.delete could not inspect the path', UNDO)
      }
      const exists = gate.exists
      logOutcome(logger, 'stub.fs.delete', true)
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
