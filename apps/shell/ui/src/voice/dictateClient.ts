import { createHelperLink, eventName } from './helperLink'
import { DEFAULT_LOCAL_SETTINGS, STOP_PHRASE } from './localClient'
import type { DictateVoiceClientOptions, HelperMessage, LocalConfig, LocalVoiceSettings, OrbState } from './types'

/**
 * Dictation (T-028): the helper hears, the text goes to the agent exactly as if it were typed in the command bar.
 * No model call, no speech output: this client never sends `speak`, and never calls `voice.turn` or approves
 * anything (approvals happen on the confirm sheet only). Same surface as the other voice clients. A transcript is
 * passed to `submit` and dropped; nothing here logs or stores it.
 */
export function createDictateVoiceClient(options: DictateVoiceClientOptions) {
  const link = createHelperLink(options.io)
  let state: OrbState = 'idle'
  let held = false
  let listening = false
  let config: LocalConfig | null = null
  /** Bumped by each press and by stop, so a transcript that arrives after either is dropped. */
  let epoch = 0
  /** The epoch of the press that started the current listen; a final from any other epoch is stale. */
  let listenEpoch = -1
  let submitsInFlight = 0
  let subscribed = false

  const settings = (): LocalVoiceSettings => options.settings?.() ?? DEFAULT_LOCAL_SETTINGS

  function setState(next: OrbState): void {
    if (next === state) return
    state = next
    options.onState?.(next)
  }

  function fail(error: unknown, fallback: string): void {
    const message = error instanceof Error && error.message ? error.message : fallback
    options.onError?.(message)
  }

  function settle(): void {
    if (held || listening || submitsInFlight > 0) return
    setState('idle')
  }

  function onHelper(message: HelperMessage): void {
    switch (eventName(message)) {
      case 'listen.final':
        if (typeof message.text === 'string') void onFinal(message.text)
        break
      case 'error':
        held = false
        listening = false
        options.onError?.(typeof message.message === 'string' ? message.message : 'The voice engine reported an error.')
        settle()
        break
      case 'helper.exited':
        held = false
        listening = false
        options.onError?.('The voice engine restarted.')
        settle()
        break
    }
  }

  async function ensureLink(): Promise<void> {
    await link.start()
    if (!subscribed) {
      subscribed = true
      link.onEvent(onHelper)
    }
  }

  /** Only the engine and the glossary matter here; the persona and voice settings are for speech. */
  async function loadConfig(): Promise<LocalConfig> {
    const prefs = settings()
    config = (await options.ipc('voice.local_config', {
      persona_context: options.personaContext?.() ?? {},
      settings: { stt_engine: prefs.stt_engine, native_voice: prefs.native_voice, strategy: prefs.strategy },
    })) as LocalConfig
    return config
  }

  async function onFinal(text: string): Promise<void> {
    listening = false
    // Stopped, or pressed again, since this listen began: the user no longer wants this transcript.
    if (listenEpoch !== epoch) {
      settle()
      return
    }
    const mine = epoch
    const transcript = text.trim()
    if (!transcript) {
      settle()
      return
    }
    if (STOP_PHRASE.test(transcript)) {
      await stop()
      return
    }
    setState('thinking')
    submitsInFlight += 1
    try {
      await options.submit(transcript, 'voice')
    } catch (error) {
      if (mine === epoch) fail(error, 'Voice is unavailable; the text bar still works.')
    } finally {
      submitsInFlight -= 1
    }
    settle()
  }

  async function stop(): Promise<void> {
    epoch += 1
    listening = false
    setState('idle')
    try {
      await link.send({ cmd: 'stop' })
    } catch (error) {
      fail(error, 'Could not stop the voice engine.')
    }
    try {
      await options.ipc('voice.tool_call', { tool: 'cancel' })
    } catch {
      options.onError?.('Could not cancel the task.')
    }
  }

  return {
    get state(): OrbState {
      return state
    },
    get sessionId(): string | null {
      return null
    },
    async pressTalk(): Promise<void> {
      held = true
      epoch += 1
      const mine = epoch
      try {
        await ensureLink()
        // Press always flushes playback, then listens.
        await link.send({ cmd: 'stop' })
        const current = config ?? (await loadConfig())
        if (!held || mine !== epoch) return
        // No locale means the Mac's own language (the helper reads it): a fixed en-US hurt recognition elsewhere, e.g. en-IN.
        await link.send({ cmd: 'listen.start', engine: current.stt_engine, ...(options.locale ? { locale: options.locale } : {}), glossary: current.glossary })
        listenEpoch = mine
        listening = true
        setState('listening')
      } catch (error) {
        held = false
        listening = false
        fail(error, 'Voice is unavailable; the text bar still works.')
        settle()
      }
    },
    releaseTalk(): void {
      if (!held) return
      held = false
      if (!listening) return
      setState('thinking')
      void link.send({ cmd: 'listen.stop' }).catch((error: unknown) => {
        listening = false
        fail(error, 'Could not stop listening.')
        settle()
      })
    },
    setSessionOpen(): void {},
    /** Settings changed: the next press reads a fresh engine and glossary. */
    requestReconfigure(): void {
      config = null
    },
    /** Dictation is silent: narration is ignored. */
    handleNarration(): void {},
    stop,
    close(): void {
      epoch += 1
      link.dispose()
      subscribed = false
      setState('idle')
    },
  }
}

export type DictateVoiceClient = ReturnType<typeof createDictateVoiceClient>
