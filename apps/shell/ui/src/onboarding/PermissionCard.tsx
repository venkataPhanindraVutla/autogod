import { Button } from '../components/ui/button'
import { systemNames } from '../lib/systemNames'
import { PERMISSION_INFO, stateLabels, type PermissionsController } from './permissions'
import { useStore } from './store'

const cardClass = 'flex flex-col gap-2 rounded-xl border border-border bg-card p-4 text-sm text-card-foreground'

/**
 * Shown where the user tried something a missing permission blocks. It explains why, opens the one
 * fixed System Settings pane on a click, and re-reads the status on a click. It never retries on its own.
 */
export function PermissionCard({ controller }: { controller: PermissionsController }) {
  const { card, status, error } = useStore(controller.store)
  if (!card) return null
  const info = PERMISSION_INFO[card.permission]
  const state = status?.[card.permission]
  return (
    <section data-panel="permission-card" data-permission={card.permission} role="alert" className={cardClass}>
      <h2 className="font-medium">{info.label} is off, so “{card.feature}” could not run</h2>
      <p className="text-muted-foreground">{info.why} Only this feature is paused; everything else still works.</p>
      {state ? (
        <p data-state={state} className="text-xs text-muted-foreground">
          Status: {stateLabels()[state] ?? state}
        </p>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={() => void controller.openSettings(card.permission)}>
          Open System Settings
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => void controller.checkAgain()}>
          Check again
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => controller.dismissCard()}>
          Dismiss
        </Button>
      </div>
    </section>
  )
}

/** The one-time note before the first push-to-talk. The system prompt itself comes later, from the voice helper. */
export function MicExplainer({ controller, chord }: { controller: PermissionsController; chord: string | null }) {
  const { micExplainer, error } = useStore(controller.store)
  if (!micExplainer) return null
  return (
    <section data-panel="mic-explainer" className={cardClass}>
      <h2 className="font-medium">Omnis listens only while you hold the key</h2>
      <p className="text-muted-foreground">
        {chord ? `Hold ${formatChord(chord)} and speak; let go and it stops. ` : ''}
        {systemNames().osName} will ask for microphone access the first time Omnis starts listening. Nothing is recorded in between.
      </p>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div>
        <Button type="button" size="sm" onClick={() => void controller.acknowledgeMic()}>
          Got it
        </Button>
      </div>
    </section>
  )
}

/** `Control+Alt+Shift+Backspace` as the keys read on a Mac keyboard. */
export function formatChord(chord: string): string {
  const symbols: Record<string, string> = { CommandOrControl: '⌘', Command: '⌘', Control: '⌃', Alt: '⌥', Option: '⌥', Shift: '⇧', Backspace: '⌫', Space: 'Space' }
  return chord
    .split('+')
    .map((part) => symbols[part] ?? part)
    .join(' ')
}
