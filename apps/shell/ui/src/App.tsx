import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { BridgeContext, useCommandBarShown } from './host/BridgeContext'
import type { IpcBridge } from './ipc/bridge'
import { createShellController } from './ipc/controller'
import { ApiKeyPanel, Shell } from './panels/Shell'
import { VoiceHost, createHostVoiceController } from './host/VoiceHost'
import { OnboardingHost, createOnboarding } from './onboarding/OnboardingHost'
import { useStore } from './onboarding/store'
import { createTauriHost } from './onboarding/tauriHost'
import { createSettingsSections } from './settings/sections'
import { VoiceSettingsPanel } from './voice'

/** Counts the times the command-bar shortcut showed the window; the shell turns each into "focus the command input". */
function CommandBarSignal({ onShown }: { onShown: () => void }) {
  useCommandBarShown(onShown)
  return null
}

/** The live shell: the same panels as the dev fixtures, fed by daemon events through the bridge. */
export function App({ bridge }: { bridge: IpcBridge }) {
  const [controller] = useState(() => createShellController(bridge))
  const [host] = useState(() => createTauriHost())
  const [onboarding] = useState(() => createOnboarding(host))
  // One settings controller, shared by the voice panel, Settings and the first-run voice step.
  const [voiceSettings] = useState(() => createHostVoiceController(bridge, host))
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  const [commandBarSignal, setCommandBarSignal] = useState(0)
  const view = useSyncExternalStore(controller.subscribe, controller.getView)
  const { shortcuts } = useStore(onboarding.flow.store)
  useEffect(() => {
    void controller.start()
    return () => controller.dispose()
  }, [controller])
  useEffect(() => () => voiceSettings.dispose(), [voiceSettings])
  const setApiKey = controller.actions.setApiKey
  const sections = useMemo(
    () => createSettingsSections({ bridge, flow: onboarding.flow, permissions: onboarding.permissions, voice: voiceSettings, shortcuts, actions: controller.actions }),
    [bridge, controller.actions, onboarding, shortcuts, voiceSettings],
  )
  return (
    <BridgeContext.Provider value={bridge}>
      <CommandBarSignal onShown={() => setCommandBarSignal((n) => n + 1)} />
      <Shell
        view={view}
        theme={theme}
        onThemeChange={setTheme}
        actions={controller.actions}
        commandBarSignal={commandBarSignal}
        voice={<VoiceHost bridge={bridge} controller={voiceSettings} micGate={onboarding.permissions.micGate} submit={controller.actions.submit} />}
        onboarding={
          <OnboardingHost
            bridge={bridge}
            onboarding={onboarding}
            apiKey={setApiKey ? <ApiKeyPanel actions={controller.actions} /> : null}
            voice={<VoiceSettingsPanel controller={voiceSettings} />}
          />
        }
        settings={sections}
      />
    </BridgeContext.Provider>
  )
}
