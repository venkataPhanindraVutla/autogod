import type { ReactNode } from 'react'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { ScrollArea } from '../components/ui/scroll-area'
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '../components/ui/sheet'
import type { ShellFixture, TakeoverMessage } from '../fixtures/shell'

export function Shell({
  fixture,
  theme,
  onThemeChange,
  send,
  voice,
}: {
  fixture: ShellFixture
  theme: 'light' | 'dark'
  onThemeChange?: (theme: 'light' | 'dark') => void
  send?: (message: TakeoverMessage) => void
  /** T-301 mount point: `<VoicePanel options={...} />` from `../voice`. */
  voice?: ReactNode
}) {
  return (
    <div data-theme={theme} className={theme === 'dark' ? 'dark' : 'light'}>
      <div className="min-h-screen bg-background text-foreground">
        <div className="mx-auto flex max-w-5xl flex-col gap-4 p-4">
          <header className="flex items-center justify-between gap-3">
            <Tray fixture={fixture.tray} />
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
          {voice}
          <CommandBar fixture={fixture.command} />
          <div className="grid gap-4 md:grid-cols-2">
            <Timeline fixture={fixture.timeline} />
            <ConfirmSheet fixture={fixture.confirm} />
          </div>
          <TakeoverPanel fixture={fixture.takeover} send={send} />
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

function Tray({ fixture }: { fixture: ShellFixture['tray'] }) {
  return (
    <Panel name="tray" title="Tray">
      <p className="text-sm">
        <span className="font-medium">{fixture.label}</span>
        <span className="text-muted-foreground"> · {fixture.status}</span>
      </p>
    </Panel>
  )
}

function CommandBar({ fixture }: { fixture: ShellFixture['command'] }) {
  return (
    <Panel name="command" title="Command">
      <Input aria-label="Command" placeholder={fixture.placeholder} />
    </Panel>
  )
}

function Timeline({ fixture }: { fixture: ShellFixture['timeline'] }) {
  return (
    <Panel name="timeline" title="Timeline">
      <ScrollArea className="h-40">
        <ol className="flex flex-col gap-2">
          {fixture.map((step) => (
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

function ConfirmSheet({ fixture }: { fixture: ShellFixture['confirm'] }) {
  return (
    <div data-panel="confirm">
      <Sheet open>
        <SheetContent aria-describedby={undefined}>
          <SheetHeader>
            <SheetTitle>{fixture.title}</SheetTitle>
            <SheetDescription>Tier {fixture.tier}. A click confirms. Voice cannot.</SheetDescription>
          </SheetHeader>
          {fixture.targets.length === 0 ? (
            <p>No targets in this confirmation</p>
          ) : (
            <ul className="flex flex-col gap-1 text-sm">
              {fixture.targets.map((target) => (
                <li key={target}>{target}</li>
              ))}
            </ul>
          )}
          <SheetFooter>
            <Button variant="outline" type="button">
              Cancel
            </Button>
            <Button variant="destructive" type="button">
              Confirm
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  )
}

export function TakeoverPanel({
  fixture,
  send,
}: {
  fixture: ShellFixture['takeover']
  send?: (message: TakeoverMessage) => void
}) {
  const target = { taskId: fixture.taskId, nodeId: fixture.nodeId }
  return (
    <Panel name="takeover" title="Takeover">
      <p className="mb-1 text-xs text-muted-foreground" data-reason={fixture.reason}>
        {fixture.reason.replace('_', ' ')}
      </p>
      <p className="mb-3 text-sm">{fixture.detail}</p>
      <div className="flex gap-2">
        <Button type="button" onClick={() => send?.({ type: 'takeover.resume', ...target })}>
          {fixture.resumeLabel}
        </Button>
        <Button type="button" variant="outline" onClick={() => send?.({ type: 'takeover.cancel', ...target })}>
          {fixture.cancelLabel}
        </Button>
      </div>
    </Panel>
  )
}
