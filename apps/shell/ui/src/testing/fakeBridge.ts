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
  const barHandlers = new Set<() => void>()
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
    showBar: () => barHandlers.forEach((h) => h()),
    listenerCount: () => eventHandlers.size + pttHandlers.size + barHandlers.size,
  }
}
