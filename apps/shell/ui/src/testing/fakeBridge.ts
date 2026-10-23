import type { HelperMessage, NarrationPayload } from '../voice/types'
import type { IpcBridge, IpcMethodName, PttPhase, TaskEvent } from '../ipc/bridge'

export interface RecordedCall {
  method: string
  params: unknown
}

/** A fake daemon behind the bridge interface: tests push events and read what the UI called. */
export function createFakeBridge(results: Partial<Record<IpcMethodName, (params: unknown) => unknown>> = {}) {
  const calls: RecordedCall[] = []
  const eventHandlers = new Set<(event: TaskEvent) => void>()
  const pttHandlers = new Set<(phase: PttPhase) => void>()
  const narrationHandlers = new Set<(payload: NarrationPayload) => void>()
  const barHandlers = new Set<() => void>()
  const ioHandlers = new Set<(message: HelperMessage) => void>()
  const ioSent: Array<Record<string, unknown>> = []
  const bridge: IpcBridge = {
    async call(method, params) {
      calls.push({ method, params })
      const handler = results[method]
      if (!handler) throw new Error(`no fake result for ${method}`)
      return (await handler(params)) as never
    },
    async onTaskEvent(handler) {
      eventHandlers.add(handler)
      return () => void eventHandlers.delete(handler)
    },
    async onPushToTalk(handler) {
      pttHandlers.add(handler)
      return () => void pttHandlers.delete(handler)
    },
    async onVoiceNarration(handler) {
      narrationHandlers.add(handler)
      return () => void narrationHandlers.delete(handler)
    },
    async voiceIoSend(command) {
      ioSent.push(command)
      // Like the real helper, listen commands are answered.
      if (command.cmd === 'listen.start' || command.cmd === 'listen.stop') {
        setTimeout(() => ioHandlers.forEach((handler) => handler({ id: command.id, ok: true } as never)), 0)
      }
    },
    async onVoiceIo(handler) {
      ioHandlers.add(handler)
      return () => void ioHandlers.delete(handler)
    },
    async onCommandBar(handler) {
      barHandlers.add(handler)
      return () => void barHandlers.delete(handler)
    },
  }
  return {
    bridge,
    calls,
    emit: (event: TaskEvent) => eventHandlers.forEach((h) => h(event)),
    press: (phase: PttPhase) => pttHandlers.forEach((h) => h(phase)),
    narrate: (payload: NarrationPayload) => narrationHandlers.forEach((h) => h(payload)),
    ioSent,
    helperSays: (message: HelperMessage) => ioHandlers.forEach((h) => h(message)),
    showBar: () => barHandlers.forEach((h) => h()),
    listenerCount: () => eventHandlers.size + pttHandlers.size + barHandlers.size + narrationHandlers.size + ioHandlers.size,
  }
}
