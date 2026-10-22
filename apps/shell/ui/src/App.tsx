import { useEffect, useState, useSyncExternalStore } from 'react'
import { BridgeContext, useCommandBarShown } from './host/BridgeContext'
import type { IpcBridge } from './ipc/bridge'
import { createShellController } from './ipc/controller'
import { AuditPanels } from './panels/AuditPanels'
import { ApiKeyPanel, Shell } from './panels/Shell'
import { VoiceHost, createHostVoiceController } from './host/VoiceHost'
import { OnboardingHost, createOnboarding } from './onboarding/OnboardingHost'
import { createTauriHost } from './onboarding/tauriHost'
import { VoiceSettingsPanel } from './voice'

function FocusOnShow() {
  useCommandBarShown(() => document.querySelector<HTMLInputElement>('input[name="command"]')?.focus())
  return null
}

/** The live shell: the same panels as the dev fixtures, fed by daemon events through the bridge. */
export function App({ bridge }: { bridge: IpcBridge }) {
  const [controller] = useState(() => createShellController(bridge))
  const [onboarding] = useState(() => createOnboarding(createTauriHost()))
  // One settings controller, shared by the voice panel and the first-run voice step.
  const [voiceSettings] = useState(() => createHostVoiceController(bridge))
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  const view = useSyncExternalStore(controller.subscribe, controller.getView)
  useEffect(() => {
    void controller.start()
    return () => controller.dispose()
  }, [controller])
  return (
    <BridgeContext.Provider value={bridge}>
      <FocusOnShow />
      <Shell
        view={view}
        theme={theme}
        onThemeChange={setTheme}
        actions={controller.actions}
        voice={<VoiceHost bridge={bridge} controller={voiceSettings} micGate={onboarding.permissions.micGate} />}
        onboarding={
          <OnboardingHost
            bridge={bridge}
            onboarding={onboarding}
            apiKey={controller.actions.setApiKey ? <ApiKeyPanel actions={controller.actions} /> : null}
            voice={<VoiceSettingsPanel controller={voiceSettings} />}
          />
        }
        audit={<AuditPanels />}
      />
    </BridgeContext.Provider>
  )
}
