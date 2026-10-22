import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import type { IpcBridge } from '../ipc/bridge'
import { createLedgerController, type LedgerActions, type LedgerView } from './auditController'

/**
 * The ledger viewer (T-503). Read-only: the only actions are filter, load more and export. Rows are shown as
 * the ledger stored them (arguments were redacted when written and are not shown here at all).
 */
export function LedgerPanel({ view, actions }: { view: LedgerView; actions?: LedgerActions }) {
  return (
    <section data-panel="ledger" className="rounded-xl border border-border bg-card p-4 text-card-foreground">
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Ledger</h2>
        <p role="status" aria-live="polite" data-verification={view.verified === null ? 'pending' : view.verified ? 'verified' : 'broken'} className={`text-sm font-medium ${view.verified === false ? 'text-destructive' : ''}`}>
          {view.verification}
        </p>
      </div>
      <form
        className="mb-3 flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const input = event.currentTarget.elements.namedItem('ledger-task')
          if (input instanceof HTMLInputElement) actions?.filterByTask(input.value.trim())
        }}
      >
        <Input name="ledger-task" aria-label="Filter by task" placeholder="Task id" defaultValue={view.taskFilter} autoComplete="off" />
        <Button type="submit" variant="outline" size="sm">
          Filter
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => actions?.exportLedger()}>
          Export
        </Button>
      </form>
      {view.notice ? (
        <p role="alert" data-notice className="mb-2 text-sm text-destructive">
          {view.notice}
        </p>
      ) : null}
      {view.exportedPath ? (
        <p data-exported className="mb-2 text-xs text-muted-foreground">
          Exported to {view.exportedPath}
        </p>
      ) : null}
      {view.rows.length === 0 && !view.loading ? (
        <p className="text-sm text-muted-foreground">No ledger entries.</p>
      ) : (
        <div role="region" aria-label="Ledger entries" tabIndex={0} className="max-h-72 overflow-auto rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-primary">
          <table className="w-full text-left text-xs">
            <thead className="text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Time</th>
                <th scope="col" className="py-1 pr-3 font-medium">Task</th>
                <th scope="col" className="py-1 pr-3 font-medium">Capability</th>
                <th scope="col" className="py-1 pr-3 font-medium">Tier</th>
                <th scope="col" className="py-1 pr-3 font-medium">Rung</th>
                <th scope="col" className="py-1 pr-3 font-medium">Approver</th>
                <th scope="col" className="py-1 font-medium">Outcome</th>
              </tr>
            </thead>
            <tbody>
              {view.rows.map((row) => (
                <tr key={row.seq} data-seq={row.seq} className="border-t border-border">
                  <td className="py-1 pr-3">{row.time}</td>
                  <td className="py-1 pr-3">{row.task}</td>
                  <td className="py-1 pr-3">{row.capability}</td>
                  <td className="py-1 pr-3">{row.tier}</td>
                  <td className="py-1 pr-3">{row.rung}</td>
                  <td className="py-1 pr-3">{row.approver}</td>
                  <td className="py-1 font-mono" title="Digest of the result">{row.outcome}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {view.hasMore ? (
        <Button type="button" variant="outline" size="sm" className="mt-2" disabled={view.loading} onClick={() => actions?.loadMore()}>
          Older entries
        </Button>
      ) : null}
    </section>
  )
}

/** Loads on mount, which runs the verification too. */
export function LedgerPanelHost({ bridge }: { bridge: IpcBridge }) {
  const [controller] = useState(() => createLedgerController(bridge))
  const view = useSyncExternalStore(controller.subscribe, controller.getView)
  useEffect(() => controller.actions.open(), [controller])
  return <LedgerPanel view={view} actions={controller.actions} />
}
