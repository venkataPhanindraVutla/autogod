import type {
  DataChannelLike,
  MicTrackLike,
  NarrationPayload,
  OrbState,
  PeerConnectionLike,
  VoiceClientOptions,
} from './types'

/** The only tools the model can have; anything else a data channel names is answered with an error, never relayed. */
const RELAYED_TOOLS = new Set(['delegate', 'status', 'cancel'])
const STOP_PHRASE = /^\s*(?:ok(?:ay)?[, ]+)?(?:stop|cancel|stop that|cancel that|never ?mind)[.! ]*$/i

interface Session {
  id: string
  pc: PeerConnectionLike
  channel: DataChannelLike
  mic: MicTrackLike[]
  audioProduced: boolean
}

/**
 * Realtime over WebRTC. The ephemeral secret returned by `voice.session` is
 * used once for the SDP exchange and is never stored or logged.
 */
export function createVoiceClient(options: VoiceClientOptions) {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as NonNullable<VoiceClientOptions['fetchImpl']>)
  let session: Session | null = null
  let state: OrbState = 'idle'
  let held = false
  let sessionOpen = false
  let awaitingApproval = false
  let reconfigureWanted = false
  const handledCalls = new Set<string>()

  function setState(next: OrbState): void {
    if (next === state) return
    state = next
    options.onState?.(next)
    if (next === 'idle' && reconfigureWanted) void reconfigure()
  }

  function send(event: unknown): void {
    if (session?.channel.readyState === 'open') session.channel.send(JSON.stringify(event))
  }

  function applyMic(): void {
    // Capture only while push-to-talk is held, or while the user has the session held open.
    for (const track of session?.mic ?? []) track.enabled = held || sessionOpen
  }

  async function open(previousId?: string): Promise<void> {
    const params = {
      persona_context: options.personaContext?.() ?? {},
      ...(previousId ? { previous_session_id: previousId, audio_produced: session?.audioProduced ?? true } : {}),
    }
    const reply = (await options.ipc('voice.session', params)) as
      | { action: 'update'; session_update: unknown }
      | { action: 'new'; session_id: string; client_secret: string; calls_url: string }
    if (reply.action === 'update') {
      send(reply.session_update)
      return
    }
    const pc = options.createPeerConnection()
    const stream = await options.getUserMedia()
    const mic = stream.getAudioTracks()
    const channel = pc.createDataChannel('oai-events')
    const next: Session = { id: reply.session_id, pc, channel, mic, audioProduced: false }
    for (const track of mic) {
      track.enabled = false
      pc.addTrack(track, stream)
    }
    pc.ontrack = (event) => options.attachRemoteAudio?.(event.streams[0])
    channel.onmessage = (event) => onMessage(next, event.data)
    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const response = await fetchImpl(reply.calls_url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reply.client_secret}`, 'Content-Type': 'application/sdp' },
      body: offer.sdp ?? '',
    })
    if (!response.ok) {
      closeSession(next)
      throw new Error(`realtime connect failed (${response.status})`)
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: await response.text() })
    const old = session
    session = next
    if (old) closeSession(old)
    applyMic()
    setState('idle')
  }

  function closeSession(s: Session): void {
    for (const track of s.mic) track.stop()
    s.channel.close()
    s.pc.close()
  }

  async function reconfigure(): Promise<void> {
    reconfigureWanted = false
    if (!session) return
    try {
      await open(session.id)
    } catch {
      options.onError?.('Could not reconfigure voice; text bar still works.')
    }
  }

  function parse(data: unknown): Record<string, unknown> | null {
    if (typeof data !== 'string') return null
    try {
      const value: unknown = JSON.parse(data)
      return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  function onMessage(from: Session, data: unknown): void {
    if (from !== session && session !== null) return
    const message = parse(data)
    if (!message || typeof message.type !== 'string') return
    switch (message.type) {
      case 'input_audio_buffer.speech_started':
        // Realtime already interrupts and truncates playback on WebRTC; we only reflect it.
        setState('listening')
        break
      case 'response.created':
        setState('thinking')
        break
      case 'output_audio_buffer.started':
        from.audioProduced = true
        setState('speaking')
        break
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        setState('idle')
        break
      case 'conversation.item.input_audio_transcription.completed':
        if (typeof message.transcript === 'string') void onTranscript(message.transcript)
        break
      case 'response.done':
        void onResponseDone(message)
        break
    }
  }

  async function onTranscript(transcript: string): Promise<void> {
    if (STOP_PHRASE.test(transcript)) {
      await stop()
      return
    }
    if (awaitingApproval) {
      try {
        const reply = (await options.ipc('voice.tool_call', { tool: 'approve', transcript: transcript.slice(0, 300) })) as { ok: boolean; message: string }
        if (reply.ok) awaitingApproval = false
        say(reply.message)
      } catch {
        say('That approval was not accepted. Use the confirm sheet.')
      }
    }
  }

  async function onResponseDone(message: Record<string, unknown>): Promise<void> {
    const response = message.response as { output?: Array<Record<string, unknown>> } | undefined
    const calls = (response?.output ?? []).filter((item) => item.type === 'function_call')
    if (calls.length === 0) {
      setState('idle')
      return
    }
    for (const call of calls) {
      const callId = String(call.call_id ?? '')
      if (!callId || handledCalls.has(callId)) continue
      handledCalls.add(callId)
      send({
        type: 'conversation.item.create',
        item: { type: 'function_call_output', call_id: callId, output: await relay(String(call.name ?? ''), String(call.arguments ?? '{}')) },
      })
    }
    send({ type: 'response.create' })
  }

  async function relay(name: string, rawArgs: string): Promise<string> {
    if (!RELAYED_TOOLS.has(name)) return JSON.stringify({ ok: false, message: 'That tool does not exist.' })
    let args: Record<string, unknown>
    try {
      args = JSON.parse(rawArgs) as Record<string, unknown>
    } catch {
      return JSON.stringify({ ok: false, message: 'Bad tool arguments.' })
    }
    try {
      const reply = (await options.ipc('voice.tool_call', { tool: name, ...args })) as { message: string; ok: boolean }
      return JSON.stringify(reply)
    } catch {
      return JSON.stringify({ ok: false, message: 'The request was rejected.' })
    }
  }

  function say(text: string): void {
    send({ type: 'response.create', response: { instructions: `Briefly tell the user, in plain words: ${text}` } })
  }

  /** Stream event `voice.narration` from the daemon. */
  function handleNarration(payload: NarrationPayload): void {
    awaitingApproval = payload.awaiting_voice_approval
    const text = payload.segments.map((s) => s.text).join(' ')
    const neutral = payload.segments.some((s) => s.register === 'neutral')
    send({
      type: 'response.create',
      response: {
        instructions: `${neutral ? 'Speak plainly and neutrally, ' : 'Say '}exactly this and nothing else: ${text}`,
      },
    })
  }

  /** "Stop": silence playback and cancel the task the voice started. */
  async function stop(): Promise<void> {
    send({ type: 'response.cancel' })
    send({ type: 'output_audio_buffer.clear' })
    awaitingApproval = false
    setState('idle')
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
      return session?.id ?? null
    },
    async pressTalk(): Promise<void> {
      held = true
      try {
        if (!session) await open()
        applyMic()
        setState('listening')
      } catch {
        held = false
        options.onError?.('Voice is unavailable; the text bar still works.')
      }
    },
    releaseTalk(): void {
      held = false
      applyMic()
      if (state === 'listening') setState('thinking')
    },
    setSessionOpen(open: boolean): void {
      sessionOpen = open
      applyMic()
    },
    /** Persona changed: update live, or mint a new session at the next turn boundary. */
    requestReconfigure(): void {
      if (!session) return
      reconfigureWanted = true
      if (state === 'idle') void reconfigure()
    },
    handleNarration,
    stop,
    close(): void {
      if (session) closeSession(session)
      session = null
      setState('idle')
    },
  }
}

export type VoiceClient = ReturnType<typeof createVoiceClient>
