import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode, type Ref } from 'react'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { ScrollArea } from '../components/ui/scroll-area'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../components/ui/sheet'
import type { ConfirmView, ShellActions, ShellView, TakeoverView } from '../model'
import { SettingsWindow, type SettingsSection } from '../settings/SettingsWindow'

export function Shell({
  view,
  theme,
  onThemeChange,
  actions,
  voice,
  onboarding,
  settings,
  commandBarSignal = 0,
}: {
  view: ShellView
  theme: 'light' | 'dark'
  onThemeChange?: (theme: 'light' | 'dark') => void
  actions?: ShellActions
  /** T-301 mount point: `<VoicePanel options={...} />` from `../voice`. */
  voice?: ReactNode
  /** T-501 mount point: first-run setup, permission cards (`../onboarding`). */
  onboarding?: ReactNode
  /** T-504: the Settings window's sections. Without any, the Settings button is not shown. */
  settings?: SettingsSection[]
  /** Bumped by the host each time the command-bar shortcut shows the window. */
  commandBarSignal?: number
}) {
  const [showSettings, setShowSettings] = useState(false)
  const [focusCommand, setFocusCommand] = useState(0)
  const commandInput = useRef<HTMLInputElement>(null)
  const settingsButton = useRef<HTMLButtonElement>(null)
  const returnToButton = useRef(false)

  // One way to the command bar: the host's global chord (the signal) and Command-K or Control-K inside the window.
  const requestCommandBar = useCallback(() => {
    returnToButton.current = false
    setShowSettings(false)
    setFocusCommand((n) => n + 1)
  }, [])
  useEffect(() => {
    if (commandBarSignal > 0) requestCommandBar()
  }, [commandBarSignal, requestCommandBar])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        requestCommandBar()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [requestCommandBar])
  useEffect(() => {
    if (focusCommand > 0) commandInput.current?.focus()
  }, [focusCommand])
  // Settings is a view, not a dialog: opening it moves focus to its heading, and Done puts focus back on the button.
  useEffect(() => {
    if (showSettings) document.querySelector<HTMLElement>('[data-settings-title]')?.focus()
    else if (returnToButton.current) {
      returnToButton.current = false
      settingsButton.current?.focus()
    }
  }, [showSettings])

  return (
    <div data-theme={theme} className={theme === 'dark' ? 'dark' : 'light'}>
      <div className="min-h-screen bg-background text-foreground">
        <div className="mx-auto flex max-w-5xl flex-col gap-4 p-4">
          <header className="flex items-center justify-between gap-3">
            <h1 className="sr-only">Omnis</h1>
            <Tray view={view.tray} />
            <div className="flex gap-2">
              {settings && settings.length > 0 ? (
                <Button ref={settingsButton} variant="outline" size="sm" aria-expanded={showSettings} onClick={() => setShowSettings((open) => !open)}>
                  Settings
                </Button>
              ) : null}
              {onThemeChange ? (
                <>
                  <Button variant="outline" size="sm" aria-pressed={theme === 'light'} onClick={() => onThemeChange('light')}>
                    Light
                  </Button>
                  <Button variant="outline" size="sm" aria-pressed={theme === 'dark'} onClick={() => onThemeChange('dark')}>
                    Dark
                  </Button>
                </>
              ) : null}
            </div>
          </header>
          {view.notice ? (
            <p role="alert" data-notice className="rounded-lg border border-destructive px-3 py-2 text-sm text-destructive">
              {view.notice}
            </p>
          ) : null}
          {onboarding}
          {view.takeover ? <TakeoverPanel view={view.takeover} actions={actions} /> : null}
          {/* The main view stays mounted while Settings is open, so push-to-talk keeps working. */}
          <main hidden={showSettings} className="flex flex-col gap-4">
            <CommandBar view={view.command} actions={actions} inputRef={commandInput} />
            {voice}
            <Timeline steps={view.timeline} />
          </main>
          {showSettings && settings ? (
            <SettingsWindow
              sections={settings}
              onClose={() => {
                returnToButton.current = true
                setShowSettings(false)
              }}
            />
          ) : null}
          {view.confirm ? <ConfirmSheet view={view.confirm} actions={actions} /> : null}
        </div>
      </div>
    </div>
  )
}

function Panel({ name, title, children }: { name: string; title: string; children: ReactNode }) {
  return (
    <section data-panel={name} aria-label={title} className="rounded-xl border border-border bg-card p-4 text-card-foreground">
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

/**
 * Blank input is ignored. Returns whether a submit was sent, so the form knows to clear itself. With `steerTaskId`
 * the text is a note for that running task (ADR-0013), not a new request.
 */
export function handleCommandSubmit(text: string, actions?: ShellActions, steerTaskId?: string | null): boolean {
  const trimmed = text.trim()
  if (!trimmed || !actions) return false
  if (steerTaskId && actions.steer) actions.steer(steerTaskId, trimmed)
  else actions.submit(trimmed)
  return true
}

function CommandBar({ view, actions, inputRef }: { view: ShellView['command']; actions?: ShellActions; inputRef?: Ref<HTMLInputElement> }) {
  const [steering, setSteering] = useState(false)
  const steerTo = steering && view.steerTaskId && actions?.steer ? view.steerTaskId : null
  return (
    <Panel name="command" title="Command">
      {view.question ? <p className="mb-2 text-sm">{view.question}</p> : null}
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const form = event.currentTarget
          const input = form.elements.namedItem('command')
          if (input instanceof HTMLInputElement && handleCommandSubmit(input.value, actions, steerTo)) {
            form.reset()
            setSteering(false)
          }
        }}
      >
        <Input
          ref={inputRef}
          name="command"
          aria-label="Command"
          placeholder={view.question ? 'Answer' : steerTo ? 'Add a note to the running task' : view.placeholder}
          autoComplete="off"
        />
        {view.steerTaskId && actions?.steer ? (
          <Button type="button" variant="outline" size="sm" data-steer aria-pressed={steering} onClick={() => setSteering((on) => !on)}>
            Add to running task
          </Button>
        ) : null}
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
      <ScrollArea className="h-40" label="Timeline steps">
        {/* role="list" keeps the list for VoiceOver, which drops it when the bullets are styled away. */}
        <ol role="list" className="flex flex-col gap-2">
          {steps.map((step) => (
            <li key={step.id} data-step-state={step.state} className="flex flex-wrap items-center justify-between rounded-lg bg-muted px-3 py-2 text-sm">
              <span>{step.title}</span>
              <span className="text-muted-foreground">
                <span className="sr-only">Status: </span>
                {step.state}
              </span>
              {/* Text only: React escapes it, and nothing here parses markdown or HTML. */}
              {step.detail ? <p data-step-detail className="basis-full whitespace-pre-wrap pt-1">{step.detail}</p> : null}
            </li>
          ))}
        </ol>
      </ScrollArea>
    </Panel>
  )
}

/** Where focus goes when the sheet closes and the element that had it is gone: the command bar. */
function focusFallback(): void {
  document.querySelector<HTMLInputElement>('input[name="command"]')?.focus()
}

/**
 * Approves with a click or a key press and nothing else: the `method` sent is 'click' for a pointer
 * activation and 'key' when the button was activated from the keyboard (a click event with detail 0).
 * There is no voice path here (AGENTS.md rule 8).
 *
 * The sheet is modal: focus stays inside it and returns to where it was when it closes. Escape closes it and
 * leaves the task waiting (it neither approves nor rejects); a button in its place reopens it.
 */
export function ConfirmSheet({ view, actions }: { view: ConfirmView; actions?: ShellActions }) {
  // A new request (another task or other nodes) opens the sheet again.
  const requestKey = `${view.taskId}:${view.items.map((item) => item.nodeId).join(',')}`
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const open = dismissedKey !== requestKey
  const [firstOrigin] = useState<HTMLElement | null>(() => (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null))
  const returnTo = useRef<HTMLElement | null>(firstOrigin)
  const reviewButton = useRef<HTMLButtonElement>(null)

  return (
    <div data-panel="confirm">
      {open ? null : (
        <section aria-label="Confirmation waiting" data-confirm-waiting className="flex items-center justify-between gap-3 rounded-xl border border-destructive bg-card p-4 text-sm text-card-foreground">
          <p>
            {view.title} is waiting for your confirmation (tier {view.tier}).
          </p>
          <Button
            ref={reviewButton}
            type="button"
            size="sm"
            onClick={() => {
              // This button goes away while the sheet is open; when the sheet closes again it is back, and focus goes to it.
              returnTo.current = null
              setDismissedKey(null)
            }}
          >
            Review confirmation
          </Button>
        </section>
      )}
      <Sheet
        open={open}
        onOpenChange={(next) => {
          if (!next) setDismissedKey(requestKey)
        }}
      >
        <SheetContent
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            const target = returnTo.current
            if (target?.isConnected) target.focus()
            else if (reviewButton.current?.isConnected) reviewButton.current.focus()
            else focusFallback()
          }}
        >
          <ConfirmSheetContent view={view} actions={actions} />
        </SheetContent>
      </Sheet>
    </div>
  )
}

/** The sheet's text and its two buttons. Tier 3 is announced assertively, lower tiers politely. */
export function ConfirmSheetContent({ view, actions }: { view: ConfirmView; actions?: ShellActions }) {
  const nodeIds = view.items.map((item) => item.nodeId)
  const taintIds = [...new Set(view.items.flatMap((item) => item.taintSources.map((source) => source.id)))]
  const confirm = (event: Pick<MouseEvent, 'detail'>) =>
    actions?.confirm({ taskId: view.taskId, nodeIds, taintIds, method: event.detail === 0 ? 'key' : 'click' })
  return (
    <>
      <p role={view.tier === 3 ? 'alert' : 'status'} aria-live={view.tier === 3 ? 'assertive' : 'polite'} data-announcement className="sr-only">
        Confirmation needed, tier {view.tier}: {view.title}. Confirm with a click or key press. Voice cannot confirm.
      </p>
      <SheetHeader>
        <SheetTitle>{view.title}</SheetTitle>
        <SheetDescription>Tier {view.tier}. A click or key press confirms. Voice cannot. Escape closes this and leaves the task waiting.</SheetDescription>
      </SheetHeader>
      {view.graph.length > 0 ? (
        <ol role="list" data-graph className="flex flex-col gap-1 text-xs text-muted-foreground">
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
            <ul role="list" className="flex flex-col gap-1">
              {item.targets.map((target) => (
                <li key={target}>{target}</li>
              ))}
            </ul>
          )}
          {item.escalations.length > 0 ? <p className="text-xs text-muted-foreground">Raised by: {item.escalations.join(', ')}</p> : null}
          {item.taintSources.length > 0 ? (
            <p className="text-xs text-destructive">This task read the content below, which could be trying to steer it. Check this step before it runs.</p>
          ) : null}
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
    </>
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
