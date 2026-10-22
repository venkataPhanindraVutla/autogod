import { Button } from '../components/ui/button'
import type { IpcBridge } from '../ipc/bridge'
import type { ShellActions } from '../model'
import { DiagnosticsPanelHost } from '../panels/DiagnosticsPanel'
import { LedgerPanelHost } from '../panels/LedgerPanel'
import { ApiKeyPanel } from '../panels/Shell'
import { VoiceSettingsPanel, type VoiceSettingsController } from '../voice'
import type { SettingsSection } from './SettingsWindow'
import { Folders, Overview } from '../onboarding/OnboardingPanel'
import { formatChord } from '../onboarding/PermissionCard'
import type { OnboardingFlow } from '../onboarding/flow'
import type { ShortcutConfig } from '../onboarding/hostApi'
import type { PermissionsController } from '../onboarding/permissions'
import { useStore } from '../onboarding/store'

const panel = 'flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground'
const heading = 'text-xs font-medium tracking-wide text-muted-foreground uppercase'

const TIER2: Record<string, string> = {
  notify: 'Notify: tier-2 actions run, and Omnis tells you and keeps an undo.',
  ask: 'Ask: tier-2 actions wait for your confirmation first.',
}

/** Granted folders (the same list as first-run setup) and the tier-2 mode, which is shown but not changed here. */
export function GeneralSection({ flow }: { flow: OnboardingFlow }) {
  const { settings } = useStore(flow.store)
  const mode = settings?.tier2_mode === 'ask' ? 'ask' : 'notify'
  return (
    <section data-panel="settings-general" aria-labelledby="settings-general-title" className={panel}>
      <h2 id="settings-general-title" className={heading}>
        General
      </h2>
      <div className="flex flex-col gap-1 text-sm">
        <h3 className="font-medium">Folders Omnis may use</h3>
        <Folders flow={flow} />
      </div>
      <div data-tier2-mode={mode} className="flex flex-col gap-1 text-sm">
        <h3 className="font-medium">Tier-2 actions</h3>
        <p>{TIER2[mode]}</p>
        <p className="text-xs text-muted-foreground">This is read from the settings file when Omnis starts. It is not changed from this window.</p>
      </div>
    </section>
  )
}

/** The one list of permissions, and the way back into first-run setup. */
export function PermissionsSection({ flow, permissions }: { flow: OnboardingFlow; permissions: PermissionsController }) {
  return (
    <section data-panel="settings-permissions" aria-labelledby="settings-permissions-title" className={panel}>
      <h2 id="settings-permissions-title" className={heading}>
        Permissions
      </h2>
      <Overview permissions={permissions} />
      <div>
        <Button type="button" size="sm" variant="outline" onClick={() => flow.reopen()}>
          Setup and permissions
        </Button>
      </div>
    </section>
  )
}

/** The chords as the host registered them. Read-only. */
export function ShortcutsSection({ shortcuts }: { shortcuts: ShortcutConfig | null }) {
  const rows: Array<[string, string | undefined]> = [
    ['Open the command bar', shortcuts?.command_bar],
    ['Hold to talk', shortcuts?.push_to_talk],
    ['Kill switch: stop everything', shortcuts?.kill_switch],
  ]
  return (
    <section data-panel="settings-shortcuts" aria-labelledby="settings-shortcuts-title" className={panel}>
      <h2 id="settings-shortcuts-title" className={heading}>
        Shortcuts
      </h2>
      <dl className="flex flex-col gap-2 text-sm">
        {rows.map(([label, chord]) => (
          <div key={label} className="flex items-center justify-between gap-3">
            <dt>{label}</dt>
            <dd>{chord ? <kbd className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{formatChord(chord)}</kbd> : <span className="text-muted-foreground">Not available</span>}</dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-muted-foreground">The chords are fixed in this version. Inside the window, Command-K (Control-K elsewhere) also jumps to the command bar.</p>
    </section>
  )
}

/** The Settings window's sections, in order. `App` and the accessibility tests build them from here, so there is one list. */
export function createSettingsSections(options: {
  bridge: IpcBridge
  flow: OnboardingFlow
  permissions: PermissionsController
  voice: VoiceSettingsController
  shortcuts: ShortcutConfig | null
  actions: ShellActions
}): SettingsSection[] {
  const { bridge, flow, permissions, voice, shortcuts, actions } = options
  return [
    { id: 'general', label: 'General', content: <GeneralSection flow={flow} /> },
    { id: 'voice', label: 'Voice', content: <VoiceSettingsPanel controller={voice} /> },
    { id: 'permissions', label: 'Permissions', content: <PermissionsSection flow={flow} permissions={permissions} /> },
    { id: 'privacy', label: 'Privacy', content: <DiagnosticsPanelHost bridge={bridge} /> },
    { id: 'activity', label: 'Activity', content: <LedgerPanelHost bridge={bridge} /> },
    { id: 'shortcuts', label: 'Shortcuts', content: <ShortcutsSection shortcuts={shortcuts} /> },
    ...(actions.setApiKey ? [{ id: 'api_key' as const, label: 'API key', content: <ApiKeyPanel actions={actions} /> }] : []),
  ]
}
