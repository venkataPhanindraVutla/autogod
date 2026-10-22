import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import type { HelperMessage, NarrationPayload } from '../voice/types'
import { BridgeError, type IpcBridge, type PttPhase, type TaskEvent } from './bridge'

export const EVENT_CHANNEL = 'omnis://event'
export const PTT_CHANNEL = 'omnis://ptt'
export const VOICE_IO_CHANNEL = 'voice-io'
export const COMMAND_BAR_CHANNEL = 'omnis://command-bar'

/**
 * The daemon already validated every task event (`subscribeTasks`' schema); this only drops frames
 * that are not task events, so the bundle does not need the zod schemas or the harness runtime.
 */
export function asTaskEvent(value: unknown): TaskEvent | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, payload } = value as { type?: unknown; payload?: unknown }
  if (typeof type !== 'string' || !type.startsWith('task.')) return null
  if (typeof payload !== 'object' || payload === null) return null
  if (typeof (payload as { task_id?: unknown }).task_id !== 'string') return null
  return value as TaskEvent
}

function failure(error: unknown): BridgeError {
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    return new BridgeError(String((error as { code: unknown }).code), String((error as { message: unknown }).message))
  }
  return new BridgeError('E_BRIDGE', typeof error === 'string' ? error : 'the host did not answer')
}

const STARTUP_WAIT_MS = 30_000
const STARTUP_POLL_MS = 500

/**
 * The daemon takes 10-20 s to listen (indexing runs first), and the host answers E_DAEMON_UNAVAILABLE
 * until then. That code only comes from a failed connect, so the request never reached the daemon and
 * asking again cannot run anything twice. No other code is retried.
 */
export async function retryWhileStarting<T>(
  attempt: () => Promise<T>,
  options: { waitMs?: number; pollMs?: number } = {},
): Promise<T> {
  const deadline = Date.now() + (options.waitMs ?? STARTUP_WAIT_MS)
  for (;;) {
    try {
      return await attempt()
    } catch (error) {
      const starting = error instanceof BridgeError && error.code === 'E_DAEMON_UNAVAILABLE'
      if (!starting || Date.now() >= deadline) throw error
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? STARTUP_POLL_MS))
    }
  }
}

export function createTauriBridge(): IpcBridge {
  return {
    async call(method, params) {
      return retryWhileStarting(async () => {
        try {
          return (await invoke('ipc_call', { method, params })) as never
        } catch (error) {
          throw failure(error)
        }
      })
    },
    onTaskEvent(handler) {
      return listen<unknown>(EVENT_CHANNEL, (message) => {
        const event = asTaskEvent(message.payload)
        if (event) handler(event)
      })
    },
    onPushToTalk(handler) {
      return listen<string>(PTT_CHANNEL, (message) => {
        const phase: PttPhase | null = message.payload === 'press' || message.payload === 'release' ? message.payload : null
        if (phase) handler(phase)
      })
    },
    onVoiceNarration(handler) {
      return listen<unknown>(EVENT_CHANNEL, (message) => {
        const event = message.payload as { type?: unknown; payload?: unknown } | null
        if (event?.type === 'voice.narration' && typeof event.payload === 'object' && event.payload !== null) {
          handler(event.payload as NarrationPayload)
        }
      })
    },
    async voiceIoSend(command) {
      try {
        await invoke('voice_io_send', { cmd: command })
      } catch (error) {
        throw failure(error)
      }
    },
    onVoiceIo(handler) {
      return listen<unknown>(VOICE_IO_CHANNEL, (message) => {
        if (typeof message.payload === 'object' && message.payload !== null) handler(message.payload as HelperMessage)
      })
    },
    onCommandBar(handler) {
      return listen(COMMAND_BAR_CHANNEL, () => handler())
    },
    async revealInFinder(path) {
      try {
        await invoke('reveal_export', { path })
      } catch (error) {
        throw failure(error)
      }
    },
  }
}
