import type { Diagnostics } from '../diagnostics/index.js'
import { exportPath } from '../diagnostics/index.js'
import type { IpcHandlers } from '../ipc/index.js'
import { RpcFailure } from '../ipc/index.js'
import type { Ledger } from '../ledger/index.js'

/** `ledger.*`: read-only. There is no method that edits, deletes or un-redacts a row. The export path is the daemon's, never the caller's. */
export function createLedgerHandlers(options: { ledger: Ledger; dataDir: string; now?: () => Date }): IpcHandlers {
  const now = options.now ?? (() => new Date())
  return {
    'ledger.page': (params) =>
      options.ledger.page({
        limit: params.limit,
        ...(params.before_seq === undefined ? {} : { before_seq: params.before_seq }),
        ...(params.task_id === undefined ? {} : { task_id: params.task_id }),
      }),
    'ledger.verify': () => options.ledger.verify(),
    'ledger.export': () => {
      try {
        const file = exportPath(options.dataDir, 'ledger', now())
        return { path: file, rows: options.ledger.exportJsonl(file) }
      } catch {
        throw new RpcFailure('E_UNSUPPORTED', 'the ledger could not be exported')
      }
    },
  }
}

/** `settings.diagnostics` (click or key, enforced by the schema), `diagnostics.status` and `diagnostics.export`. */
export function createDiagnosticsHandlers(diagnostics: Diagnostics): IpcHandlers {
  return {
    'settings.diagnostics': (params) => {
      try {
        return diagnostics.setEnabled(params.enabled)
      } catch {
        throw new RpcFailure('E_UNSUPPORTED', 'the diagnostics setting could not be saved')
      }
    },
    'diagnostics.status': () => diagnostics.status(),
    'diagnostics.export': () => {
      try {
        return diagnostics.exportBundle()
      } catch {
        throw new RpcFailure('E_UNSUPPORTED', 'the diagnostics could not be exported')
      }
    },
  }
}
