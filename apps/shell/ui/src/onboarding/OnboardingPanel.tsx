import type { ReactNode } from 'react'
import { Button } from '../components/ui/button'
import { STEPS, type OnboardingFlow } from './flow'
import { PERMISSION_NAMES } from './hostApi'
import { formatChord } from './PermissionCard'
import { systemNames } from '../lib/systemNames'
import { PERMISSION_INFO, stateLabels, type PermissionsController } from './permissions'
import { useStore } from './store'

const TITLES: Record<(typeof STEPS)[number], string> = {
  welcome: 'Welcome',
  api_key: 'API key',
  folders: 'Folders Omnis may use',
  voice: 'Voice',
  permissions: 'Permissions',
}

/**
 * First-run setup. The API key and voice steps reuse the shell's own panels, passed in so this folder
 * does not depend on them. Every step can be skipped; setup resumes from Settings.
 */
export function OnboardingPanel({
  flow,
  permissions,
  apiKey,
  voice,
}: {
  flow: OnboardingFlow
  permissions: PermissionsController
  /** `ApiKeyPanel`, or null when the shell has no way to set a key. */
  apiKey: ReactNode
  /** `VoiceSettingsPanel` (T-308), or null without a voice engine. */
  voice: ReactNode
}) {
  const state = useStore(flow.store)
  if (!state.open) return null
  const name = STEPS[state.step] ?? 'welcome'
  const last = state.step === STEPS.length - 1
  return (
    <section data-panel="onboarding" data-step={name} aria-labelledby="onboarding-title" className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4 text-card-foreground">
      <header className="flex items-center justify-between gap-2">
        <h2 id="onboarding-title" aria-live="polite" className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Setup · step {state.step + 1} of {STEPS.length} · {TITLES[name]}
        </h2>
        <Button type="button" size="sm" variant="outline" onClick={() => void flow.skip()}>
          Skip setup
        </Button>
      </header>

      {name === 'welcome' ? <Welcome kill={state.shortcuts?.kill_switch ?? null} /> : null}
      {name === 'api_key' ? (
        <div data-step-body="api_key" className="flex flex-col gap-2 text-sm">
          <p className="text-muted-foreground">Omnis needs an OpenAI API key to plan tasks. It is stored in your {systemNames().keychain} and never shown again.</p>
          {apiKey ?? <p className="text-muted-foreground">Setting a key is not available in this build.</p>}
        </div>
      ) : null}
      {name === 'folders' ? <Folders flow={flow} /> : null}
      {name === 'voice' ? (
        <div data-step-body="voice" className="flex flex-col gap-2 text-sm">
          <p className="text-muted-foreground">Pick how voice works. Models download only when you press Install, and their sizes are shown first.</p>
          {voice ?? <p className="text-muted-foreground">The voice engine is not installed in this build.</p>}
        </div>
      ) : null}
      {name === 'permissions' ? <Overview permissions={permissions} /> : null}

      {state.error ? (
        <p role="alert" className="text-xs text-destructive">
          {state.error}
        </p>
      ) : null}
      <footer className="flex justify-between gap-2">
        <Button type="button" size="sm" variant="outline" disabled={state.step === 0} onClick={() => void flow.back()}>
          Back
        </Button>
        <Button type="button" size="sm" onClick={() => void flow.next()}>
          {last ? 'Finish' : 'Next'}
        </Button>
      </footer>
    </section>
  )
}

function Welcome({ kill }: { kill: string | null }) {
  return (
    <div data-step-body="welcome" className="flex flex-col gap-2 text-sm">
      <p>Omnis is a local assistant for {systemNames().thisDevice}. It does things for you by typing or by voice, and asks before anything risky.</p>
      <p className="text-muted-foreground">Your files and your voice stay on {systemNames().thisDevice}. Only the text of your requests goes to the model you chose.</p>
      <p data-kill-switch>
        Kill switch: <kbd className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{kill ? formatChord(kill) : '…'}</kbd> stops everything at once.
      </p>
    </div>
  )
}

/** Also the General section of Settings (T-504): one list, not a copy. */
export function Folders({ flow }: { flow: OnboardingFlow }) {
  const { settings } = useStore(flow.store)
  const roots = settings?.roots ?? []
  return (
    <div data-step-body="folders" className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">Omnis only reads or changes files inside folders you add here. You can change this later. A change applies the next time Omnis starts.</p>
      {roots.length === 0 ? <p data-empty>No folders yet.</p> : null}
      <ul role="list" className="flex flex-col gap-1">
        {roots.map((root) => (
          <li key={root} data-root={root} className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2">
            <span className="truncate">{root}</span>
            <Button type="button" size="sm" variant="outline" aria-label={`Remove ${root}`} onClick={() => void flow.removeFolder(root)}>
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <div>
        <Button type="button" size="sm" variant="outline" onClick={() => void flow.addFolder()}>
          Add folder…
        </Button>
      </div>
    </div>
  )
}

/** Also the Permissions section of Settings (T-504). */
export function Overview({ permissions }: { permissions: PermissionsController }) {
  const { status, statusError } = useStore(permissions.store)
  // A permission this system has no equivalent for gets no row: there is nothing to grant.
  const shown = PERMISSION_NAMES.filter((name) => status?.[name] !== 'not_applicable')
  return (
    <div data-step-body="permissions" className="flex flex-col gap-2 text-sm">
      <p className="text-muted-foreground">
        This is only a status check. Omnis asks the system for each permission the first time a feature needs it, and explains why then.
      </p>
      {statusError ? <p data-probe-error>{statusError}</p> : null}
      {status && shown.length === 0 ? <p data-none-needed>No permissions are needed on this system.</p> : null}
      <ul role="list" className="flex flex-col gap-1">
        {shown.map((name) => (
          <li key={name} data-permission={name} data-state={status?.[name] ?? 'unknown'} className="flex items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2">
            <span>
              {PERMISSION_INFO[name].label}
              <span className="block text-xs text-muted-foreground">{PERMISSION_INFO[name].why}</span>
            </span>
            <span className="text-muted-foreground">{status ? (stateLabels()[status[name]] ?? status[name]) : 'Unknown'}</span>
          </li>
        ))}
      </ul>
      <div>
        <Button type="button" size="sm" variant="outline" onClick={() => void permissions.refresh()}>
          Refresh
        </Button>
      </div>
    </div>
  )
}
