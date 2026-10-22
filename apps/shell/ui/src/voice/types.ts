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
