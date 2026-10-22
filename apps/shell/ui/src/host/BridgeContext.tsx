import { createContext, useContext, useEffect, useRef } from 'react'
import type { IpcBridge, PttPhase } from '../ipc/bridge'

export const BridgeContext = createContext<IpcBridge | null>(null)

function useBridge(): IpcBridge {
  const bridge = useContext(BridgeContext)
  if (!bridge) throw new Error('BridgeContext.Provider is missing')
  return bridge
}

/**
 * Push-to-talk hook for T-301: `onPushToTalk(press|release)`. The host forwards the global shortcut's
 * key-down and key-up; repeated key-down events are already collapsed to one `press`.
 */
export function usePushToTalk(onPushToTalk: (phase: PttPhase) => void): void {
  const bridge = useBridge()
  const latest = useRef(onPushToTalk)
  latest.current = onPushToTalk
  useEffect(() => subscribeAsync(bridge.onPushToTalk((phase) => latest.current(phase))), [bridge])
}

/** Runs `handler` whenever the command-bar shortcut shows the window. */
export function useCommandBarShown(handler: () => void): void {
  const bridge = useBridge()
  const latest = useRef(handler)
  latest.current = handler
  useEffect(() => subscribeAsync(bridge.onCommandBar(() => latest.current())), [bridge])
}

/** Adapts a promised unsubscribe to an effect cleanup, including the case where cleanup runs first. */
function subscribeAsync(pending: Promise<() => void>): () => void {
  let cancelled = false
  let off: (() => void) | null = null
  void pending.then((fn) => {
    if (cancelled) fn()
    else off = fn
  })
  return () => {
    cancelled = true
    off?.()
  }
}
