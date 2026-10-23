import { createHelperLink, eventName } from './helperLink'
import type { HelperMessage, LocalConfig, LocalVoiceClientOptions, LocalVoiceSettings, NarrationPayload, OrbState, SpeakSegment } from './types'

export const STOP_PHRASE = /^\s*(?:ok(?:ay)?[, ]+)?(?:stop|cancel|stop that|cancel that|never ?mind)[.! ]*$/i

export const DEFAULT_LOCAL_SETTINGS: LocalVoiceSettings = { mode: 'dictate', stt_engine: 'apple', native_voice: '', strategy: 'designed' }

let conversations = 0
const newConversationId = (): string => `conv-${Date.now().toString(36)}-${(conversations += 1)}`

/**
 * Local voice (ADR-0009): the helper hears and speaks, the daemon decides what to say. Same surface as
 * `createVoiceClient`. The helper and daemon are injected, so tests run with no audio and no network.
 * Nothing here logs or stores a transcript; it passes through to `voice.turn` and is dropped.
 */
export function createLocalVoiceClient(options: LocalVoiceClientOptions) {
  const link = createHelperLink(options.io)
  let state: OrbState = 'idle'
  let held = false
  let sessionOpen = false
  let listening = false
  let awaitingApproval = false
  let config: LocalConfig | null = null
  let conversationId = newConversationId()
  /** Bumped by each press and by stop, so a reply that arrives after either is dropped, not spoken. */
  let epoch = 0
  let turnsInFlight = 0
  let speaking = false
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
    if (held || listening || turnsInFlight > 0) return
    setState(speaking ? 'speaking' : 'idle')
  }

  function onHelper(message: HelperMessage): void {
    switch (eventName(message)) {
      case 'listen.final':
        if (typeof message.text === 'string') void onFinal(message.text)
        break
      case 'speak.started':
        speaking = true
        if (!listening && !held) setState('speaking')
        break
      case 'speak.done':
        speaking = false
        settle()
        break
      case 'speech.detected':
        // Barge-in only while the user holds the session open; push-to-talk already flushes on press.
        if (sessionOpen && speaking) void link.send({ cmd: 'stop' }).catch(() => {})
        break
      case 'error':
        held = false
        listening = false
        speaking = false
        options.onError?.(typeof message.message === 'string' ? message.message : 'The voice engine reported an error.')
        settle()
        break
      case 'helper.exited':
        held = false
        listening = false
        speaking = false
        awaitingApproval = false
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

  async function loadConfig(): Promise<LocalConfig> {
    const prefs = settings()
    const next = (await options.ipc('voice.local_config', {
      persona_context: options.personaContext?.() ?? {},
      settings: { stt_engine: prefs.stt_engine, native_voice: prefs.native_voice, strategy: prefs.strategy },
    })) as LocalConfig
    const ref = next.persona.strategy === 'designed' ? options.preparedVoice?.(next.persona.id, next.design_prompt_hash) : undefined
    config = ref ? { ...next, persona: { ...next.persona, ref_voice: ref } } : next
    return config
  }

  /** True when the command went out; the state then follows `speak.started` and `speak.done`. */
  async function speak(segments: SpeakSegment[]): Promise<boolean> {
    const usable = segments.filter((s) => s.text.trim().length > 0).slice(0, 20)
    if (usable.length === 0) return false
    try {
      await ensureLink()
      const current = config ?? (await loadConfig())
      await link.send({
        cmd: 'speak',
        segments: usable.map((s) => ({ text: s.text.slice(0, 2000), register: s.register })),
        persona: current.persona,
        native_voice: current.native_voice,
        volume: 1,
      })
      return true
    } catch (error) {
      fail(error, 'Could not speak; the text bar still works.')
      return false
    }
  }

  async function onFinal(text: string): Promise<void> {
    listening = false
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
    turnsInFlight += 1
    let toSpeak: SpeakSegment[] | null = null
    try {
      if (awaitingApproval) {
        // The spoken yes is relayed as-is; the daemon checks it, and the reply is always spoken neutrally.
        const reply = (await options.ipc('voice.tool_call', { tool: 'approve', transcript: transcript.slice(0, 300) })) as { ok: boolean; message: string }
        if (mine === epoch) {
          if (reply.ok) awaitingApproval = false
          toSpeak = [{ text: reply.message, register: 'neutral' }]
        }
      } else {
        const reply = (await options.ipc('voice.turn', {
          conversation_id: conversationId,
          transcript,
          persona_context: options.personaContext?.() ?? {},
        })) as { segments: SpeakSegment[] }
        if (mine === epoch) toSpeak = reply.segments
      }
    } catch (error) {
      if (mine === epoch) {
        fail(error, 'Voice is unavailable; the text bar still works.')
        if (awaitingApproval) toSpeak = [{ text: 'That approval was not accepted. Use the confirm sheet.', register: 'neutral' }]
      }
    } finally {
      turnsInFlight -= 1
    }
    const sent = toSpeak ? await speak(toSpeak) : false
    if (!sent) settle()
  }

  async function stop(): Promise<void> {
    epoch += 1
    awaitingApproval = false
    listening = false
    speaking = false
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
      return conversationId
    },
    async pressTalk(): Promise<void> {
      held = true
      epoch += 1
      const mine = epoch
      try {
        await ensureLink()
        // Press always flushes playback, then listens.
        await link.send({ cmd: 'stop' })
        const current = await loadConfig()
        if (!held || mine !== epoch) return
        // No locale means the Mac's own language (the helper reads it): a fixed en-US hurt recognition elsewhere, e.g. en-IN.
        await link.send({ cmd: 'listen.start', engine: current.stt_engine, ...(options.locale ? { locale: options.locale } : {}), glossary: current.glossary })
        listening = true
        speaking = false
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
    setSessionOpen(open: boolean): void {
      sessionOpen = open
    },
    /** Persona or settings changed: the next press reads a fresh config. */
    requestReconfigure(): void {
      config = null
    },
    /** `voice.narration`: spoken directly, no model call. */
    handleNarration(payload: NarrationPayload): void {
      awaitingApproval = payload.awaiting_voice_approval
      void speak(payload.segments.map((s) => ({ text: s.text, register: s.register }))).then((sent) => {
        if (!sent) settle()
      })
    },
    stop,
    close(): void {
      epoch += 1
      const closing = conversationId
      conversationId = newConversationId()
      link.dispose()
      subscribed = false
      void Promise.resolve(options.ipc('voice.close', { conversation_id: closing })).catch(() => {})
      setState('idle')
    },
  }
}

export type LocalVoiceClient = ReturnType<typeof createLocalVoiceClient>
