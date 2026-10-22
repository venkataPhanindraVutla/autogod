/**
 * omnisd's local IPC. One unix socket carries JSON-RPC requests and a
 * streamed event channel so the UI does not open a second connection.
 * The socket is mode 0600 because later calls will carry task arguments
 * that must not be readable by other local users.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import { RPC_APP_ERROR, RpcFailure } from './errors.js'
import { IPC_METHODS, isIpcMethod, type IpcHandlers } from './methods.js'
import { isAliveSocket, unlinkStaleSocket } from './socket.js'

const MAX_LINE_BYTES = 1_048_576

export interface IpcEvent {
  type: string
  payload: unknown
}

export interface Omnisd {
  socketPath: string
  emit: (event: IpcEvent) => void
  stop: () => Promise<void>
}

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: number | string | null
  method?: string
  params?: unknown
}

export interface OmnisdOptions {
  socketPath: string
  /** Task API handlers. Params and results are validated against `IPC_METHODS`; an unregistered method is `-32601`. */
  methods?: IpcHandlers
}

export async function startOmnisd(options: OmnisdOptions): Promise<Omnisd> {
  const { socketPath } = options
  const methods = options.methods ?? {}
  if (await isAliveSocket(socketPath)) {
    throw new Error(`omnisd is already listening on ${socketPath}`)
  }
  await unlinkStaleSocket(socketPath)
  await fs.promises.mkdir(pathDir(socketPath), { recursive: true })

  const subscribers = new Set<net.Socket>()
  let stopped = false

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
        socket.destroy()
        return
      }
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim().length > 0) handleLine(socket, line)
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('close', () => {
      subscribers.delete(socket)
    })
    socket.on('error', () => {
      subscribers.delete(socket)
    })
  })

  function handleLine(socket: net.Socket, line: string): void {
    let message: JsonRpcRequest
    try {
      message = JSON.parse(line) as JsonRpcRequest
    } catch {
      write(socket, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
      return
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      write(socket, {
        jsonrpc: '2.0',
        id: message.id ?? null,
        error: { code: -32600, message: 'invalid request' },
      })
      return
    }
    if (message.method === 'ping') {
      write(socket, { jsonrpc: '2.0', id: message.id ?? null, result: { pong: true } })
      return
    }
    if (message.method === 'subscribe') {
      subscribers.add(socket)
      write(socket, { jsonrpc: '2.0', id: message.id ?? null, result: { subscribed: true } })
      return
    }
    const name = message.method
    if (isIpcMethod(name) && methods[name]) {
      void dispatch(socket, message.id ?? null, name, message.params)
      return
    }
    write(socket, {
      jsonrpc: '2.0',
      id: message.id ?? null,
      error: { code: -32601, message: `method not found: ${message.method}` },
    })
  }

  async function dispatch(
    socket: net.Socket,
    id: number | string | null,
    name: keyof typeof IPC_METHODS,
    params: unknown,
  ): Promise<void> {
    const spec = IPC_METHODS[name]
    const parsed = spec.params.safeParse(params ?? {})
    if (!parsed.success) {
      // Paths and codes only: an issue message can echo a value the caller sent.
      write(socket, {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32602,
          message: 'invalid params',
          data: { issues: parsed.error.issues.slice(0, 10).map((issue) => ({ path: issue.path.join('.'), code: issue.code })) },
        },
      })
      return
    }
    try {
      const handler = methods[name] as (input: unknown) => unknown
      const result = spec.result.parse(await handler(parsed.data))
      write(socket, { jsonrpc: '2.0', id, result })
    } catch (error) {
      if (error instanceof RpcFailure) {
        write(socket, { jsonrpc: '2.0', id, error: { code: error.rpcCode, message: error.message, data: { code: error.code } } })
        return
      }
      // Never forward an unexpected error's text: it may carry task content.
      write(socket, { jsonrpc: '2.0', id, error: { code: RPC_APP_ERROR, message: 'internal error', data: { code: 'E_UNSUPPORTED' } } })
    }
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      fs.chmodSync(socketPath, 0o600)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })

  return {
    socketPath,
    emit(event) {
      const frame = `${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: event })}\n`
      for (const socket of subscribers) socket.write(frame)
    },
    stop() {
      if (stopped) return Promise.resolve()
      stopped = true
      for (const socket of subscribers) socket.destroy()
      subscribers.clear()
      return new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error)
            return
          }
          fs.rm(socketPath, { force: true }, (rmError) => {
            if (rmError) reject(rmError)
            else resolve()
          })
        })
      })
    },
  }
}

export function defaultSocketPath(): string {
  return `/tmp/omnisd-${process.getuid?.() ?? 'user'}-${randomUUID()}.sock`
}

function write(socket: net.Socket, message: unknown): void {
  socket.write(`${JSON.stringify(message)}\n`)
}

function pathDir(socketPath: string): string {
  const index = socketPath.lastIndexOf('/')
  return index <= 0 ? '/' : socketPath.slice(0, index)
}
