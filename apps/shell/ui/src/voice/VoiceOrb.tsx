import { useEffect, useMemo, useState } from 'react'
import { Button } from '../components/ui/button'
import { createVoiceClient } from './client'
import type { OrbState, VoiceClientOptions } from './types'

const LABEL: Record<OrbState, string> = {
  idle: 'Idle',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
}

/** The orb alone: state in, markup out. Motion is a slow opacity pulse and respects reduced motion. */
export function VoiceOrb({ state }: { state: OrbState }) {
  return (
    <span
      data-slot="voice-orb"
      data-voice-state={state}
      role="img"
      aria-label={`Voice ${LABEL[state]}`}
      className={
        'inline-block size-3 rounded-full bg-primary transition-opacity motion-reduce:animate-none ' +
        (state === 'idle' ? 'opacity-30' : state === 'thinking' ? 'opacity-60' : 'animate-pulse opacity-100')
      }
    />
  )
}

/**
 * Push-to-talk control. Until T-305 forwards the Tauri hotkey, the button is
 * the trigger; call `client.pressTalk()` / `releaseTalk()` from the host event later.
 */
export function VoicePanel({
  options,
  onClient,
}: {
  options: Omit<VoiceClientOptions, 'onState'>
  /** T-305: lets the host drive push-to-talk and narration on the client this panel owns. */
  onClient?: (client: ReturnType<typeof createVoiceClient>) => void
}) {
  const [state, setState] = useState<OrbState>('idle')
  const [error, setError] = useState<string | null>(null)
  const client = useMemo(
    () => createVoiceClient({ ...options, onState: setState, onError: setError }),
    // The client owns a live connection; rebuild only if the caller swaps its IPC.
    [options.ipc],
  )
  useEffect(() => {
    onClient?.(client)
    return () => client.close()
  }, [client])
  return (
    <div data-panel="voice" className="flex items-center gap-2">
      <VoiceOrb state={state} />
      <Button
        variant="outline"
        size="sm"
        onPointerDown={() => void client.pressTalk()}
        onPointerUp={() => client.releaseTalk()}
        onPointerLeave={() => client.releaseTalk()}
      >
        Hold to talk
      </Button>
      <span className="text-xs text-muted-foreground" aria-live="polite">
        {error ?? LABEL[state]}
      </span>
    </div>
  )
}
