import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Button } from '../components/ui/button'
import type { IpcBridge, PttPhase } from '../ipc/bridge'
import type { MicGate } from '../onboarding/permissions'
import { VoicePanel, VoiceSettingsPanel, createVoiceSettingsController, type VoiceSettingsController } from '../voice'
import type { IpcCall, LocalVoiceClientOptions, NarrationPayload, VoiceClientOptions, VoiceClientSurface, VoiceIo } from '../voice/types'
import { usePushToTalk } from './BridgeContext'

/** Host press/release drives the client's talk gate. Exported so tests can wire it to a fake bridge. */
export function pushToTalkHandler(client: Pick<VoiceClientSurface, 'pressTalk' | 'releaseTalk'>) {
  return (phase: PttPhase) => {
    if (phase === 'press') void client.pressTalk()
    else client.releaseTalk()
  }
}

export function narrationHandler(client: Pick<VoiceClientSurface, 'handleNarration'>) {
  return (payload: NarrationPayload) => client.handleNarration(payload)
}

function voiceOptions(bridge: IpcBridge): Omit<VoiceClientOptions, 'onState'> {
  const ipc: IpcCall = (method, params) => bridge.call(method as never, params as never)
  return {
    ipc,
    createPeerConnection: () => new RTCPeerConnection() as never,
    getUserMedia: () => navigator.mediaDevices.getUserMedia({ audio: true }) as never,
    attachRemoteAudio: (stream) => {
      const audio = new Audio()
      audio.srcObject = stream as MediaStream
      void audio.play()
    },
  }
}

function browserStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The shell's two voice doors as the local client and the settings panel see them. */
export function voiceIoOf(bridge: IpcBridge): VoiceIo {
  return { send: (command) => bridge.voiceIoSend(command), onEvent: (handler) => bridge.onVoiceIo(handler) }
}

/**
 * The real voice panel, with the host's push-to-talk and narration events wired to its client.
 * `voice.mode` (Settings) picks the client: local (helper plus `voice.turn`) or Realtime.
 */
export function createHostVoiceController(bridge: IpcBridge): VoiceSettingsController {
  const ipc: IpcCall = (method, params) => bridge.call(method as never, params as never)
  return createVoiceSettingsController({ ipc, io: voiceIoOf(bridge), storage: browserStorage() })
}

/**
 * `controller` lets the first-run setup share the settings this panel uses (T-501). `micGate` holds a
 * press back until the one-time microphone explainer was acknowledged, and while the microphone is denied.
 */
export function VoiceHost({ bridge, controller: shared, micGate }: { bridge: IpcBridge; controller?: VoiceSettingsController; micGate?: MicGate }) {
  const client = useRef<VoiceClientSurface | null>(null)
  const options = useRef(voiceOptions(bridge))
  const ipc: IpcCall = options.current.ipc
  const controller = useMemo(() => shared ?? createHostVoiceController(bridge), [bridge, shared])
  const settings = useSyncExternalStore(controller.subscribe, controller.settings)
  const [showSettings, setShowSettings] = useState(false)
  const local: Omit<LocalVoiceClientOptions, 'onState' | 'onError'> = useMemo(
    () => ({ ipc, io: voiceIoOf(bridge), settings: controller.settings, preparedVoice: controller.preparedVoice }),
    [bridge, controller],
  )
  usePushToTalk((phase) => {
    if (micGate?.intercept(phase)) return
    if (client.current) pushToTalkHandler(client.current)(phase)
  })
  useEffect(() => controller.subscribe(() => client.current?.requestReconfigure()), [controller])
  useEffect(() => (shared ? undefined : () => controller.dispose()), [controller, shared])
  useEffect(() => {
    let off: (() => void) | null = null
    let cancelled = false
    void bridge.onVoiceNarration((payload) => client.current && narrationHandler(client.current)(payload)).then((fn) => {
      if (cancelled) fn()
      else off = fn
    })
    return () => {
      cancelled = true
      off?.()
    }
  }, [bridge])
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <VoicePanel options={options.current} local={local} mode={settings.mode} onClient={(c) => (client.current = c)} />
        <Button variant="outline" size="sm" aria-expanded={showSettings} onClick={() => setShowSettings((v) => !v)}>
          Voice settings
        </Button>
      </div>
      {showSettings ? <VoiceSettingsPanel controller={controller} /> : null}
    </div>
  )
}
