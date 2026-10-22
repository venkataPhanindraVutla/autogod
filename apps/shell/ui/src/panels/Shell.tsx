import type { MouseEvent, ReactNode } from 'react'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { ScrollArea } from '../components/ui/scroll-area'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../components/ui/sheet'
import type { ConfirmView, ShellActions, ShellView, TakeoverView } from '../model'

export function Shell({
  view,
  theme,
  onThemeChange,
  actions,
  voice,
  onboarding,
  audit,
}: {
  view: ShellView
  theme: 'light' | 'dark'
  onThemeChange?: (theme: 'light' | 'dark') => void
  actions?: ShellActions
  /** T-301 mount point: `<VoicePanel options={...} />` from `../voice`. */
  voice?: ReactNode
  /** T-501 mount point: first-run setup, permission cards (`../onboarding`). */
  onboarding?: ReactNode
  /** T-503 mount point: `<AuditPanels />` from `./AuditPanels` (ledger viewer and diagnostics). */
  audit?: ReactNode
}) {
  return (
    <div data-theme={theme} className={theme === 'dark' ? 'dark' : 'light'}>
      <div className="min-h-screen bg-background text-foreground">
        <div className="mx-auto flex max-w-5xl flex-col gap-4 p-4">
          <header className="flex items-center justify-between gap-3">
            <Tray view={view.tray} />
            {onThemeChange ? (
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => onThemeChange('light')}>
                  Light
                </Button>
                <Button variant="outline" size="sm" onClick={() => onThemeChange('dark')}>
                  Dark
                </Button>
              </div>
            ) : null}
          </header>
          {view.notice ? (
            <p role="alert" data-notice className="rounded-lg border border-destructive px-3 py-2 text-sm text-destructive">
              {view.notice}
            </p>
          ) : null}
          {onboarding}
          <CommandBar view={view.command} actions={actions} />
          {voice}
          {actions?.setApiKey ? <ApiKeyPanel actions={actions} /> : null}
          <Timeline steps={view.timeline} />
          {audit}
          {view.confirm ? <ConfirmSheet view={view.confirm} actions={actions} /> : null}
          {view.takeover ? <TakeoverPanel view={view.takeover} actions={actions} /> : null}
        </div>
      </div>
    </div>
  )
}

function Panel({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <section data-panel={name} className="rounded-xl border border-border bg-card p-4 text-card-foreground">
      <h2 className="mb-3 text-xs font-medium tracking-wide text-muted-foreground uppercase">{title}</h2>
      {children}
    </section>
  )
}

function Tray({ view }: { view: ShellView['tray'] }) {
  return (
    <Panel name="tray" title="Tray">
      <p className="text-sm">
        <span className="font-medium">{view.label}</span>
        <span className="text-muted-foreground"> · {view.status}</span>
      </p>
    </Panel>
  )
}

/** Blank input is ignored. Returns whether a submit was sent, so the form knows to clear itself. */
export function handleCommandSubmit(text: string, actions?: ShellActions): boolean {
  const trimmed = text.trim()
  if (!trimmed || !actions) return false
  actions.submit(trimmed)
  return true
}

function CommandBar({ view, actions }: { view: ShellView['command']; actions?: ShellActions }) {
  return (
    <Panel name="command" title="Command">
      {view.question ? <p className="mb-2 text-sm">{view.question}</p> : null}
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          const input = form.elements.namedItem('command')
          if (input instanceof HTMLInputElement && handleCommandSubmit(input.value, actions)) form.reset()
        }}
      >
        <Input name="command" aria-label="Command" placeholder={view.question ? 'Answer' : view.placeholder} autoComplete="off" />
      </form>
    </Panel>
  )
}

/** Blank input is ignored. The field is write-only and is cleared once sent. */
export function handleApiKeySubmit(key: string, actions?: ShellActions): boolean {
  const trimmed = key.trim()
  if (!trimmed || !actions?.setApiKey) return false
  actions.setApiKey(trimmed)
  return true
}

export function ApiKeyPanel({ actions }: { actions: ShellActions }) {
  return (
    <Panel name="api-key" title="API key">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          const input = form.elements.namedItem('api-key')
          if (input instanceof HTMLInputElement && handleApiKeySubmit(input.value, actions)) form.reset()
        }}
      >
        <Input name="api-key" type="password" aria-label="API key" placeholder="Set API key" autoComplete="off" />
      </form>
    </Panel>
  )
}

function Timeline({ steps }: { steps: ShellView['timeline'] }) {
  return (
    <Panel name="timeline" title="Timeline">
      <ScrollArea className="h-40">
        <ol className="flex flex-col gap-2">
          {steps.map((step) => (
            <li key={step.id} className="flex items-center justify-between rounded-lg bg-muted px-3 py-2 text-sm">
              <span>{step.title}</span>
              <span className="text-muted-foreground">{step.state}</span>
            </li>
          ))}
        </ol>
      </ScrollArea>
    </Panel>
  )
}

/**
 * Approves with a click or a key press and nothing else: the `method` sent is 'click' for a pointer
 * activation and 'key' when the button was activated from the keyboard (a click event with detail 0).
 * There is no voice path here (AGENTS.md rule 8).
 */
export function ConfirmSheet({ view, actions }: { view: ConfirmView; actions?: ShellActions }) {
  const nodeIds = view.items.map((item) => item.nodeId)
  const taintIds = [...new Set(view.items.flatMap((item) => item.taintSources.map((source) => source.id)))]
  const confirm = (event: Pick<MouseEvent, 'detail'>) =>
    actions?.confirm({ taskId: view.taskId, nodeIds, taintIds, method: event.detail === 0 ? 'key' : 'click' })
  return (
    <div data-panel="confirm">
      <Sheet open>
        <SheetContent aria-describedby={undefined}>
          <SheetHeader>
            <SheetTitle>{view.title}</SheetTitle>
            <SheetDescription>Tier {view.tier}. A click or key press confirms. Voice cannot.</SheetDescription>
          </SheetHeader>
          {view.graph.length > 0 ? (
            <ol data-graph className="flex flex-col gap-1 text-xs text-muted-foreground">
              {view.graph.map((row) => (
                <li key={row.nodeId}>
                  {row.capabilityId} · tier {row.tier} · {row.confirmation}
                </li>
              ))}
            </ol>
          ) : null}
          {view.items.map((item) => (
            <div key={item.nodeId} data-node={item.nodeId} className="flex flex-col gap-1 text-sm">
              <p className="font-medium">
                {item.capabilityId} · tier {item.tier}
              </p>
              {item.targets.length === 0 ? (
                <p>No targets in this confirmation</p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {item.targets.map((target) => (
                    <li key={target}>{target}</li>
                  ))}
                </ul>
              )}
              {item.escalations.length > 0 ? <p className="text-xs text-muted-foreground">Raised by: {item.escalations.join(', ')}</p> : null}
              {item.taintSources.map((source) => (
                <p key={source.id} data-taint={source.id} className="text-xs text-destructive">
                  Untrusted {source.source.replace('_', ' ')}: {source.label}
                </p>
              ))}
              <p className="text-xs text-muted-foreground" data-readback>
                {item.readback}
              </p>
            </div>
          ))}
          <SheetFooter>
            <Button variant="outline" type="button" onClick={() => actions?.reject(view.taskId)}>
              Reject
            </Button>
            <Button variant="destructive" type="button" onClick={confirm}>
              Confirm
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  )
}

export function TakeoverPanel({ view, actions }: { view: TakeoverView; actions?: ShellActions }) {
  return (
    <Panel name="takeover" title="Takeover">
      <p className="mb-1 text-xs text-muted-foreground" data-reason={view.reason}>
        {view.reason.replace('_', ' ')}
      </p>
      <p className="mb-3 text-sm">{view.detail}</p>
      <div className="flex gap-2">
        <Button type="button" onClick={() => actions?.resumeHuman(view.taskId, view.nodeId)}>
          {view.resumeLabel}
        </Button>
        <Button type="button" variant="outline" onClick={() => actions?.cancel(view.taskId)}>
          {view.cancelLabel}
        </Button>
      </div>
    </Panel>
  )
}
