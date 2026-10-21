import type { ChromeApi, ChromePort } from './chrome-types.js'
import { ExtError } from './handler.js'

export const HOST_NAME = 'com.omnis.bridge'
export const MAX_MESSAGE_BYTES = 1_048_576

interface Request {
  id: string
  secret: string
  method: string
  params?: unknown
}

function parseRequest(raw: unknown): Request | null {
  if (typeof raw !== 'object' || raw === null) return null
  const m = raw as Record<string, unknown>
  if (typeof m.id !== 'string' || typeof m.secret !== 'string' || typeof m.method !== 'string') return null
  return { id: m.id, secret: m.secret, method: m.method, params: m.params }
}

/** Constant-shape compare; the secret never leaves this function. */
function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export interface BridgeConnection {
  port: ChromePort
  /** Messages dropped for a wrong secret or a malformed envelope. */
  dropped(): number
}

/**
 * One native-messaging session. Requests with a wrong secret or no request id
 * are dropped without a reply, so a peer without the secret learns nothing.
 */
export function connectBridge(
  chrome: ChromeApi,
  secret: string,
  handle: (method: string, params: unknown) => Promise<unknown>,
  onDisconnect: () => void = () => {},
): BridgeConnection {
  const port = chrome.runtime.connectNative(HOST_NAME)
  let dropped = 0

  function send(message: Record<string, unknown>): void {
    if (JSON.stringify(message).length > MAX_MESSAGE_BYTES) {
      message = { id: message.id, secret, ok: false, error: { code: 'E_UNSUPPORTED', message: 'the reply is larger than 1 MB' } }
    }
    port.postMessage(message)
  }

  port.onMessage.addListener((raw) => {
    const request = parseRequest(raw)
    if (!request || !same(request.secret, secret)) {
      dropped += 1
      return
    }
    handle(request.method, request.params).then(
      (result) => send({ id: request.id, secret, ok: true, result }),
      (error: unknown) => {
        const known = error instanceof ExtError
        send({
          id: request.id,
          secret,
          ok: false,
          error: { code: known ? error.code : 'E_UNSUPPORTED', message: known ? error.message : 'the browser could not complete the action' },
        })
      },
    )
  })
  port.onDisconnect.addListener(onDisconnect)
  port.postMessage({ type: 'hello', secret })
  return { port, dropped: () => dropped }
}
