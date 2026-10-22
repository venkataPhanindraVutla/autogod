import { useEffect, useState, useSyncExternalStore } from 'react'
import { BridgeContext, useCommandBarShown } from './host/BridgeContext'
import type { IpcBridge } from './ipc/bridge'
import { createShellController } from './ipc/controller'
import { AuditPanels } from './panels/AuditPanels'
import { Shell } from './panels/Shell'
import { VoiceHost } from './host/VoiceHost'

function FocusOnShow() {
  useCommandBarShown(() => document.querySelector<HTMLInputElement>('input[name="command"]')?.focus())
  return null
}

/** The live shell: the same panels as the dev fixtures, fed by daemon events through the bridge. */
export function App({ bridge }: { bridge: IpcBridge }) {
  const [controller] = useState(() => createShellController(bridge))
  const [theme, setTheme] = useState<'light' | 'dark'>('light')
  const view = useSyncExternalStore(controller.subscribe, controller.getView)
  useEffect(() => {
    void controller.start()
    return () => controller.dispose()
  }, [controller])
  return (
    <BridgeContext.Provider value={bridge}>
      <FocusOnShow />
      <Shell view={view} theme={theme} onThemeChange={setTheme} actions={controller.actions} voice={<VoiceHost bridge={bridge} />} audit={<AuditPanels />} />
    </BridgeContext.Provider>
  )
}
