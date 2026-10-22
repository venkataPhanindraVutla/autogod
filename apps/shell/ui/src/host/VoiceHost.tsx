import { useEffect, useRef } from 'react'
import type { IpcBridge, PttPhase } from '../ipc/bridge'
import { VoicePanel } from '../voice'
import type { VoiceClient } from '../voice'
import type { IpcCall, NarrationPayload, VoiceClientOptions } from '../voice/types'
import { usePushToTalk } from './BridgeContext'

/** Host press/release drives the client's talk gate. Exported so tests can wire it to a fake bridge. */
export function pushToTalkHandler(client: Pick<VoiceClient, 'pressTalk' | 'releaseTalk'>) {
  return (phase: PttPhase) => {
    if (phase === 'press') void client.pressTalk()
    else client.releaseTalk()
  }
}

export function narrationHandler(client: Pick<VoiceClient, 'handleNarration'>) {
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

/** The real voice panel, with the host's push-to-talk and narration events wired to its client. */
export function VoiceHost({ bridge }: { bridge: IpcBridge }) {
  const client = useRef<VoiceClient | null>(null)
  const options = useRef(voiceOptions(bridge))
  usePushToTalk((phase) => {
    if (client.current) pushToTalkHandler(client.current)(phase)
  })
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
  return <VoicePanel options={options.current} onClient={(c) => (client.current = c)} />
}
