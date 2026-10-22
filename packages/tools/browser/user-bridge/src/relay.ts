import { timingSafeEqual } from 'node:crypto'
import net from 'node:net'
import { BridgeTimeout, BridgeUnavailable, type BridgeLink, type ExtensionReply } from './link.js'

/**
 * Chrome starts the native host and owns its stdio, so the MCP server cannot
 * be that same process. The host serves newline-delimited JSON on a local
 * socket; the MCP server connects as a client. Only the per-user runtime
 * directory should hold the socket (mode 0600).
 *
 * Every connection starts with `{"jsonrpc":"2.0","method":"ipc.hello","params":{"token"}}`
 * carrying the bridge secret (ADR-0010 §3), the same check as the daemon: a Windows named pipe is
 * readable by Everyone, and on Unix the token is a second check after the file mode. A connection
 * whose first line is anything else is closed without a reply.
 */
export const RELAY_HELLO_METHOD = 'ipc.hello'

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function isHello(line: string, token: string): boolean {
  try {
    const msg = JSON.parse(line) as { method?: unknown; params?: { token?: unknown } }
    return msg.method === RELAY_HELLO_METHOD && typeof msg.params?.token === 'string' && sameToken(msg.params.token, token)
  } catch {
    return false
  }
}

export function serveRelay(options: { socketPath: string; link: BridgeLink; token: string }): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buffer = ''
    let authenticated = false
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        if (!authenticated) {
          if (!isHello(line, options.token)) {
            socket.destroy()
            return
          }
          authenticated = true
        } else {
          void answer(line)
        }
        nl = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => {})
    async function answer(line: string): Promise<void> {
      let id: unknown = null
      try {
        const msg = JSON.parse(line) as { id?: unknown; method?: unknown; params?: unknown; timeoutMs?: unknown }
        id = msg.id
        if (typeof msg.method !== 'string') throw new Error('bad request')
        const timeout = typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined
        const reply = await options.link.request(msg.method, msg.params, timeout)
        socket.write(`${JSON.stringify({ id, reply })}\n`)
      } catch (error) {
        const kind = error instanceof BridgeTimeout ? 'timeout' : 'unavailable'
        socket.write(`${JSON.stringify({ id, failure: kind })}\n`)
      }
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ path: options.socketPath }, () => resolve(server))
  })
}

/** A BridgeLink over the relay socket. Connects per request, so a restarted host is picked up. */
export class SocketLink implements BridgeLink {
  constructor(
    private readonly socketPath: string,
    private readonly token: string,
  ) {}

  request(method: string, params: unknown, timeoutMs = 10_000): Promise<ExtensionReply> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ path: this.socketPath })
      let buffer = ''
      let settled = false
      const finish = (action: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.destroy()
        action()
      }
      const timer = setTimeout(() => finish(() => reject(new BridgeTimeout())), timeoutMs + 1000)
      socket.setEncoding('utf8')
      socket.on('connect', () => {
        const hello = { jsonrpc: '2.0', method: RELAY_HELLO_METHOD, params: { token: this.token } }
        socket.write(`${JSON.stringify(hello)}\n${JSON.stringify({ id: 1, method, params, timeoutMs })}\n`)
      })
      socket.on('error', () => finish(() => reject(new BridgeUnavailable())))
      socket.on('close', () => finish(() => reject(new BridgeUnavailable())))
      socket.on('data', (chunk: string) => {
        buffer += chunk
        const nl = buffer.indexOf('\n')
        if (nl === -1) return
        try {
          const msg = JSON.parse(buffer.slice(0, nl)) as { reply?: ExtensionReply; failure?: string }
          if (msg.reply) finish(() => resolve(msg.reply as ExtensionReply))
          else finish(() => reject(msg.failure === 'timeout' ? new BridgeTimeout() : new BridgeUnavailable()))
        } catch {
          finish(() => reject(new BridgeUnavailable()))
        }
      })
    })
  }
}
