import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../components/ui/button'
import { createVoiceClient } from './client'
import { createDictateVoiceClient } from './dictateClient'
import { createLocalVoiceClient } from './localClient'
import type { DictateSubmit, LocalVoiceClientOptions, OrbState, VoiceClientOptions, VoiceClientSurface } from './types'

/** Dictate mode without a submit path fails loudly rather than falling back to a model-backed client. */
const noSubmit: DictateSubmit = () => Promise.reject(new Error('Dictation is not available here; the text bar still works.'))

const LABEL: Record<OrbState, string> = {
  idle: 'Idle',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
}

/** The orb alone: state in, markup out. Motion is a slow opacity pulse and respects reduced motion. */
export function VoiceOrb({ state, decorative = false }: { state: OrbState; /** The panel announces the state itself, so the orb stays quiet. */ decorative?: boolean }) {
  return (
    <span
      data-slot="voice-orb"
      data-voice-state={state}
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': `Voice ${LABEL[state]}` })}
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
  local,
  mode = 'realtime',
  submit,
  onClient,
}: {
  options: Omit<VoiceClientOptions, 'onState'>
  /** ADR-0009: the local client's options. Used when `mode` is `local` or `dictate`. */
  local?: Omit<LocalVoiceClientOptions, 'onState' | 'onError'>
  /** `voice.mode`: which client this panel owns. */
  mode?: 'dictate' | 'local' | 'realtime'
  /** T-028: the shell controller's submit path. Dictate mode needs it. */
  submit?: DictateSubmit
  /** T-305: lets the host drive push-to-talk and narration on the client this panel owns. */
  onClient?: (client: VoiceClientSurface) => void
}) {
  const [state, setState] = useState<OrbState>('idle')
  const [error, setError] = useState<string | null>(null)
  const client: VoiceClientSurface = useMemo(
    () =>
      mode === 'dictate' && local
        ? createDictateVoiceClient({ ...local, submit: submit ?? noSubmit, onState: setState, onError: setError })
        : mode === 'local' && local
          ? createLocalVoiceClient({ ...local, onState: setState, onError: setError })
          : createVoiceClient({ ...options, onState: setState, onError: setError }),
    // The client owns a live connection; rebuild only if the caller swaps its IPC, the mode or the submit path.
    [options.ipc, mode, submit],
  )
  useEffect(() => {
    onClient?.(client)
    return () => client.close()
  }, [client])
  // Space or Enter held on the focused button is the keyboard form of holding the pointer down.
  const keyHeld = useRef(false)
  const releaseKey = () => {
    if (!keyHeld.current) return
    keyHeld.current = false
    client.releaseTalk()
  }
  return (
    <div data-panel="voice" role="group" aria-label="Voice" className="flex items-center gap-2">
      <VoiceOrb state={state} decorative />
      <Button
        variant="outline"
        size="sm"
        onPointerDown={() => void client.pressTalk()}
        onPointerUp={() => client.releaseTalk()}
        onPointerLeave={() => client.releaseTalk()}
        onKeyDown={(event) => {
          if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) {
            event.preventDefault()
            keyHeld.current = true
            void client.pressTalk()
          }
        }}
        onKeyUp={(event) => {
          if (event.key === ' ' || event.key === 'Enter') releaseKey()
        }}
        onBlur={releaseKey}
      >
        Hold to talk
      </Button>
      {/* The orb's state as text for screen readers: Listening, Thinking, Speaking (and Idle). */}
      <span role="status" aria-live="polite" data-voice-live className="text-xs text-muted-foreground">
        {LABEL[state]}
      </span>
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  )
}
