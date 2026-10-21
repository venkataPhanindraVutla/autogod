import net from 'node:net'
import { BridgeTimeout, BridgeUnavailable, type BridgeLink, type ExtensionReply } from './link.js'

/**
 * Chrome starts the native host and owns its stdio, so the MCP server cannot
 * be that same process. The host serves newline-delimited JSON on a local
 * socket; the MCP server connects as a client. Only the per-user runtime
 * directory should hold the socket (mode 0600).
 */
export function serveRelay(options: { socketPath: string; link: BridgeLink }): Promise<net.Server> {
  const server = net.createServer((socket) => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let nl = buffer.indexOf('\n')
      while (nl !== -1) {
        const line = buffer.slice(0, nl)
        buffer = buffer.slice(nl + 1)
        void answer(line)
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
  constructor(private readonly socketPath: string) {}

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
      socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, method, params, timeoutMs })}\n`))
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
