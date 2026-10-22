import type { HelperMessage, VoiceIo } from './types'

/** The name an event carries. The helper's lines use `event`; `type` is accepted too. */
export function eventName(message: HelperMessage): string | undefined {
  const name = message.event ?? message.type
  return typeof name === 'string' ? name : undefined
}

export interface RequestOptions {
  /** Called for every message that carries this request's id, including the final one. */
  onMessage?: (message: HelperMessage) => void
  /** Finishes the request. Default: the first message with this id that is not an event (the plain reply). */
  until?: (message: HelperMessage) => boolean
  timeoutMs?: number
}

/**
 * One subscription to the helper's `voice-io` lines. Commands get an id; a request resolves on the
 * reply (or the event named by `until`), and `onEvent` sees everything, so the clients can follow
 * listen and speak events without owning the wire format.
 */
export function createHelperLink(io: VoiceIo) {
  let counter = 0
  const pending = new Map<string, { message: (m: HelperMessage) => void }>()
  const listeners = new Set<(message: HelperMessage) => void>()
  let off: (() => void) | null = null
  let starting: Promise<void> | null = null

  function dispatch(message: HelperMessage): void {
    if (typeof message.id === 'string') pending.get(message.id)?.message(message)
    for (const listener of [...listeners]) listener(message)
  }

  function start(): Promise<void> {
    starting ??= io.onEvent(dispatch).then((unsubscribe) => {
      off = unsubscribe
    })
    return starting
  }

  return {
    start,
    onEvent(listener: (message: HelperMessage) => void): () => void {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    nextId(): string {
      counter += 1
      return `ui-${counter}`
    },
    /** Fire and forget: the command goes out and replies arrive through `onEvent`. */
    async send(command: Record<string, unknown>): Promise<string> {
      await start()
      const id = (command.id as string | undefined) ?? `ui-${(counter += 1)}`
      await io.send({ ...command, id })
      return id
    },
    async request(command: Record<string, unknown>, options: RequestOptions = {}): Promise<HelperMessage> {
      await start()
      counter += 1
      const id = `ui-${counter}`
      const until = options.until ?? ((m: HelperMessage) => eventName(m) === undefined)
      return new Promise<HelperMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error('the voice engine did not answer'))
        }, options.timeoutMs ?? 120_000)
        pending.set(id, {
          message(message) {
            options.onMessage?.(message)
            if (eventName(message) === 'error') {
              clearTimeout(timer)
              pending.delete(id)
              reject(new Error(typeof message.message === 'string' ? message.message : 'the voice engine reported an error'))
            } else if (until(message)) {
              clearTimeout(timer)
              pending.delete(id)
              resolve(message)
            }
          },
        })
        io.send({ ...command, id }).catch((error: unknown) => {
          clearTimeout(timer)
          pending.delete(id)
          reject(error instanceof Error ? error : new Error('the voice engine is not available'))
        })
      })
    },
    dispose(): void {
      off?.()
      off = null
      starting = null
      pending.clear()
      listeners.clear()
    },
  }
}

export type HelperLink = ReturnType<typeof createHelperLink>
