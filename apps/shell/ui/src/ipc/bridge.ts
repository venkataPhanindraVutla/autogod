import type { HelperMessage, NarrationPayload } from '../voice/types'
import type { IpcMethodName, IpcParams, IpcResult, TaskEvent } from '@omnis/harness/ipc'

export type { IpcMethodName, IpcParams, IpcResult, TaskEvent }

export type PttPhase = 'press' | 'release'

/**
 * The webview's only door to the daemon. The Tauri implementation forwards to the Rust host, which
 * enforces the method allowlist; tests and `?mock=1` use fakes.
 */
export interface IpcBridge {
  call<M extends IpcMethodName>(method: M, params: IpcParams<M>): Promise<IpcResult<M>>
  /** Daemon task events, in order. Resolves to an unsubscribe function. */
  onTaskEvent(handler: (event: TaskEvent) => void): Promise<() => void>
  /** Push-to-talk shortcut, forwarded by the host as press and release. T-301 consumes it. */
  onPushToTalk(handler: (phase: PttPhase) => void): Promise<() => void>
  /** `voice.narration` stream events (T-301 speaks them). */
  onVoiceNarration(handler: (payload: NarrationPayload) => void): Promise<() => void>
  /** A validated command to the local voice helper (ADR-0009 appendix A). Rejects when the engine is not installed. */
  voiceIoSend(command: Record<string, unknown>): Promise<void>
  /** Lines the voice helper printed, forwarded by the host as `voice-io`. */
  onVoiceIo(handler: (message: HelperMessage) => void): Promise<() => void>
  /** The command-bar shortcut showed the window: focus the input. */
  onCommandBar(handler: () => void): Promise<() => void>
  /** T-503: shows an export file in Finder. The host accepts only a file the daemon wrote under its exports folder. */
  revealInFinder?(path: string): Promise<void>
}

export class BridgeError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}
