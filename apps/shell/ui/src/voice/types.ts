/**
 * Structural types for the voice client. WebRTC and IPC are injected so tests
 * run with fakes (no audio device, no network) and so this folder imports no
 * harness code: the shapes below mirror the `voice.*` IPC schemas.
 */
export type OrbState = 'idle' | 'listening' | 'thinking' | 'speaking'

/** One JSON-RPC call to the task API. T-305 supplies the real one. */
export type IpcCall = (method: string, params: unknown) => Promise<unknown>

export interface DataChannelLike {
  readyState: string
  send(data: string): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
  onopen: (() => void) | null
}

export interface MicTrackLike {
  enabled: boolean
  stop(): void
}

export interface PeerConnectionLike {
  createDataChannel(label: string): DataChannelLike
  addTrack(track: MicTrackLike, stream: unknown): unknown
  createOffer(): Promise<{ type: string; sdp?: string }>
  setLocalDescription(description: { type: string; sdp?: string }): Promise<void>
  setRemoteDescription(description: { type: 'answer'; sdp: string }): Promise<void>
  close(): void
  ontrack: ((event: { streams: unknown[] }) => void) | null
}

export interface MicStreamLike {
  getAudioTracks(): MicTrackLike[]
}

export interface VoicePersonaContext {
  persona_id?: string
  custom_style?: string
  speed?: number
  keep_professional?: boolean
  nearby_behavior?: 'whisper' | 'text_only'
  profile?: 'work' | 'personal'
  screen_sharing?: boolean
  active_call?: boolean
  people_nearby?: boolean
  meeting_app_active?: boolean
  headphones?: boolean
  hour?: number
}

export interface NarrationPayload {
  task_id: string
  segments: Array<{ kind: string; text: string; register: 'neutral' | 'persona' }>
  awaiting_voice_approval: boolean
}

/** One JSON line from the voice helper (ADR-0009 appendix A). Replies carry no `event`. */
export interface HelperMessage {
  id?: string
  event?: string
  type?: string
  ok?: boolean
  [field: string]: unknown
}

/** The shell's two voice doors: the validated command and the forwarded helper lines. */
export interface VoiceIo {
  send(command: Record<string, unknown>): Promise<void>
  onEvent(handler: (message: HelperMessage) => void): Promise<() => void>
}

export interface SpeakSegment {
  text: string
  register: 'persona' | 'neutral'
}

export interface HelperPersona {
  id: string
  strategy: 'designed' | 'instruct' | 'kokoro' | 'native'
  ref_voice?: string
  instruct?: string
  kokoro_voice?: string
  speed: number
}

/** `voice.local_config` result. */
export interface LocalConfig {
  mode: 'voice' | 'whisper'
  glossary: string[]
  stt_engine: 'apple' | 'parakeet'
  native_voice: string
  persona: HelperPersona
  design_prompt: string
  design_prompt_hash: string
}

export interface LocalVoiceSettings {
  mode: 'dictate' | 'local' | 'realtime'
  stt_engine: 'apple' | 'parakeet'
  /** A native voice id from `voices.native`; empty is the system default. */
  native_voice: string
  strategy: 'designed' | 'instruct' | 'kokoro' | 'native'
}

export interface LocalVoiceClientOptions {
  ipc: IpcCall
  io: VoiceIo
  personaContext?: () => VoicePersonaContext
  /** The user's local-voice preferences, read at each press. */
  settings?: () => LocalVoiceSettings
  /** The prepared reference clip for a persona, if its design prompt has not changed since. */
  preparedVoice?: (personaId: string, designPromptHash: string) => string | undefined
  locale?: string
  onState?: (state: OrbState) => void
  onError?: (message: string) => void
}

/** The shell controller's submit path, as the dictate client needs it (T-028). */
export type DictateSubmit = (text: string, source: 'voice') => void | Promise<void>

export interface DictateVoiceClientOptions extends LocalVoiceClientOptions {
  /** Types the transcript into the agent like the command bar: answers a pending question, else starts a task. */
  submit: DictateSubmit
}

/** What both voice clients offer the host. */
export interface VoiceClientSurface {
  readonly state: OrbState
  readonly sessionId: string | null
  pressTalk(): Promise<void>
  releaseTalk(): void
  setSessionOpen(open: boolean): void
  requestReconfigure(): void
  handleNarration(payload: NarrationPayload): void
  stop(): Promise<void>
  close(): void
}

export interface VoiceClientOptions {
  ipc: IpcCall
  createPeerConnection: () => PeerConnectionLike
  getUserMedia: () => Promise<MicStreamLike>
  fetchImpl?: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>
  /** Read at each session start and switch. */
  personaContext?: () => VoicePersonaContext
  /** Plays the remote audio. Absent in tests. */
  attachRemoteAudio?: (stream: unknown) => void
  onState?: (state: OrbState) => void
  onError?: (message: string) => void
}
