import { useEffect, useState, type ReactNode } from 'react'
import { Button } from '../components/ui/button'
import type { IpcBridge } from '../ipc/bridge'
import { createOnboardingFlow, type OnboardingFlow } from './flow'
import type { OnboardingHost as HostApi } from './hostApi'
import { OnboardingPanel } from './OnboardingPanel'
import { MicExplainer, PermissionCard } from './PermissionCard'
import { createPermissionsController, type PermissionsController } from './permissions'
import { useStore } from './store'

export interface Onboarding {
  flow: OnboardingFlow
  permissions: PermissionsController
}

/** One pair of controllers per window. `App` creates them so the voice host can share the mic gate. */
export function createOnboarding(host: HostApi): Onboarding {
  const permissions = createPermissionsController(host)
  return { flow: createOnboardingFlow(host, permissions), permissions }
}

/**
 * Mounts the first-run panel, the permission card and the microphone explainer, and feeds the permission
 * controller the daemon's task events. Reads only: nothing here asks macOS for anything.
 */
export function OnboardingHost({
  bridge,
  onboarding,
  apiKey,
  voice,
}: {
  bridge: IpcBridge
  onboarding: Onboarding
  apiKey: ReactNode
  voice: ReactNode
}) {
  const { flow, permissions } = onboarding
  const { shortcuts, open, ready } = useStore(flow.store)
  const [started, setStarted] = useState(false)

  useEffect(() => {
    void permissions.start()
    void flow.start().then(() => setStarted(true))
  }, [flow, permissions])

  useEffect(() => {
    let cancelled = false
    let off: (() => void) | null = null
    void bridge.onTaskEvent((event) => permissions.handleTaskEvent(event)).then((fn) => {
      if (cancelled) fn()
      else off = fn
    })
    return () => {
      cancelled = true
      off?.()
    }
  }, [bridge, permissions])

  // Coming back from System Settings: read the grants once so the card and the mic gate are current.
  useEffect(() => {
    if (!started) return
    const onFocus = () => void permissions.refresh()
    window.addEventListener('focus', onFocus)
    void permissions.refresh()
    return () => window.removeEventListener('focus', onFocus)
  }, [permissions, started])

  return (
    <div data-onboarding-host className="flex flex-col gap-3">
      <OnboardingPanel flow={flow} permissions={permissions} apiKey={apiKey} voice={voice} />
      <MicExplainer controller={permissions} chord={shortcuts?.push_to_talk ?? null} />
      <PermissionCard controller={permissions} />
      {ready && !open ? (
        <div>
          <Button type="button" size="sm" variant="outline" onClick={() => flow.reopen()}>
            Setup and permissions
          </Button>
        </div>
      ) : null}
    </div>
  )
}
