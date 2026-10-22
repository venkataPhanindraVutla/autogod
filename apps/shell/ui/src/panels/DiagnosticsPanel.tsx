import { useEffect, useState, useSyncExternalStore } from 'react'
import { Button } from '../components/ui/button'
import type { IpcBridge } from '../ipc/bridge'
import { systemNames, type SystemNames } from '../lib/systemNames'
import { createDiagnosticsController, type DiagnosticsActions, type DiagnosticsView } from './auditController'

/**
 * Local diagnostics (T-503): off by default, no personal content, nothing is uploaded. The switch sends 'click'
 * for a pointer activation and 'key' when the button was activated from the keyboard (click detail 0).
 * There is no voice path.
 */
export function DiagnosticsPanel({ view, actions, names = systemNames() }: { view: DiagnosticsView; actions?: DiagnosticsActions; names?: SystemNames }) {
  return (
    <section data-panel="diagnostics" className="rounded-xl border border-border bg-card p-4 text-card-foreground">
      <h2 className="mb-3 text-xs font-medium tracking-wide text-muted-foreground uppercase">Diagnostics</h2>
      <p className="mb-3 text-sm text-muted-foreground">
        Off by default. When on, Omnis keeps event kinds, capability ids, tiers, error codes, timings and counts on {names.thisDevice} for 30 days. No paths, text, transcripts, recipients or URLs. Nothing is uploaded.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          role="switch"
          aria-checked={view.enabled}
          variant={view.enabled ? 'default' : 'outline'}
          size="sm"
          onClick={(event) => actions?.setEnabled(!view.enabled, event.detail === 0 ? 'key' : 'click')}
        >
          {view.enabled ? 'Diagnostics on' : 'Diagnostics off'}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => actions?.exportBundle()}>
          Export diagnostics
        </Button>
        {view.loaded ? (
          <span data-stats className="text-xs text-muted-foreground">
            {view.events} events · {view.bytes} bytes
          </span>
        ) : null}
      </div>
      {view.notice ? (
        <p role="alert" data-notice className="mt-2 text-sm text-destructive">
          {view.notice}
        </p>
      ) : null}
      {view.exportedPath ? (
        <p data-exported className="mt-2 text-xs text-muted-foreground">
          Exported to {view.exportedPath}
        </p>
      ) : null}
    </section>
  )
}

export function DiagnosticsPanelHost({ bridge }: { bridge: IpcBridge }) {
  const [controller] = useState(() => createDiagnosticsController(bridge))
  const view = useSyncExternalStore(controller.subscribe, controller.getView)
  useEffect(() => controller.actions.open(), [controller])
  return <DiagnosticsPanel view={view} actions={controller.actions} />
}
