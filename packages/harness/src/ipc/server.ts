/**
 * omnisd's local IPC. One unix socket (a named pipe on Windows) carries JSON-RPC requests and a
 * streamed event channel so the UI does not open a second connection.
 * The socket is mode 0600 because later calls will carry task arguments
 * that must not be readable by other local users. On every platform a connection must also open with
 * `ipc.hello {token}` when OMNIS_IPC_TOKEN is set (ADR-0010 §3): a named pipe is readable by Everyone.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { currentPlatform } from '@omnis/shared/platform'
import { RPC_APP_ERROR, RpcFailure } from './errors.js'
import { IPC_METHODS, isIpcMethod, type IpcHandlers } from './methods.js'
import { holdForeignSocket, isAliveSocket, socketIdentity, unlinkOwnedSocket, unlinkStaleSocket, type SocketIdentity } from './socket.js'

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
  /**
   * The per-launch secret from the shell. Default: `OMNIS_IPC_TOKEN`. When set, the first message on
   * every connection must be `ipc.hello {token}`; anything else closes the connection without a reply.
   */
  token?: string
  /**
   * `daemon.halt`: aborts all tasks like SIGUSR2. Internal, so it is not in `IPC_METHODS` or the UI
   * allowlist, and only a hello-authenticated connection may call it. Resolves to the number aborted.
   */
  halt?: () => Promise<number> | number
  /** Where the one dev-mode warning goes. Default: `process.emitWarning`. */
  warn?: (message: string) => void
}

export const IPC_HELLO_METHOD = 'ipc.hello'
export const IPC_HALT_METHOD = 'daemon.halt'

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

/** Constant time on the content and the length: both sides are hashed first. */
export function tokensMatch(expected: string, given: unknown): boolean {
  return typeof given === 'string' && timingSafeEqual(digest(expected), digest(given))
}

let warnedNoToken = false

export async function startOmnisd(options: OmnisdOptions): Promise<Omnisd> {
  const { socketPath } = options
  const methods = options.methods ?? {}
  const token = (options.token ?? process.env.OMNIS_IPC_TOKEN) || undefined
  // A Windows pipe lives in the pipe namespace: there is no file to stat, chmod, unlink or stale-check.
  const isPipe = currentPlatform().os === 'win32'
  if (!token && !warnedNoToken) {
    warnedNoToken = true
    ;(options.warn ?? ((message) => process.emitWarning(message)))('OMNIS_IPC_TOKEN is not set: IPC connections are unauthenticated (development only)')
  }
  if (await isAliveSocket(socketPath)) {
    throw new Error(`another omnisd is already listening on ${socketPath}`)
  }
  if (!isPipe) {
    await unlinkStaleSocket(socketPath)
    await fs.promises.mkdir(path.dirname(socketPath), { recursive: true })
  }

  const subscribers = new Set<net.Socket>()
  let stopped = false
  let owned: SocketIdentity | undefined

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buffer = ''
    // Without a token nothing is authenticated, which is also why `daemon.halt` needs one.
    let authenticated = false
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
        if (line.trim().length > 0) {
          if (token && !authenticated) {
            // The first message must be a valid hello. No reply, so a probe learns nothing.
            if (!acceptHello(line, token)) {
              socket.destroy()
              return
            }
            authenticated = true
            if (helloId(line) !== undefined) write(socket, { jsonrpc: '2.0', id: helloId(line), result: { ok: true } })
          } else if (isHello(line)) {
            // Already authenticated, or running without a token: a repeated hello is harmless.
            if (helloId(line) !== undefined) write(socket, { jsonrpc: '2.0', id: helloId(line), result: { ok: true } })
          } else {
            handleLine(socket, line, authenticated)
          }
        }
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

  function handleLine(socket: net.Socket, line: string, authenticated: boolean): void {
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
    if (message.method === IPC_HALT_METHOD && authenticated && options.halt) {
      void (async () => {
        try {
          write(socket, { jsonrpc: '2.0', id: message.id ?? null, result: { halted: true, aborted: await options.halt!() } })
        } catch {
          write(socket, { jsonrpc: '2.0', id: message.id ?? null, error: { code: RPC_APP_ERROR, message: 'internal error', data: { code: 'E_UNSUPPORTED' } } })
        }
      })()
      return
    }
    // Unauthenticated `daemon.halt` falls through: it is simply not a method this caller can see.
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
      if (!isPipe) fs.chmodSync(socketPath, 0o600)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
  // Recorded so `stop` never unlinks a path that a newer daemon has since taken over.
  owned = await socketIdentity(socketPath)

  return {
    socketPath,
    emit(event) {
      const frame = `${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: event })}\n`
      for (const socket of subscribers) socket.write(frame)
    },
    async stop() {
      if (stopped) return
      stopped = true
      for (const socket of subscribers) socket.destroy()
      subscribers.clear()
      const restore = isPipe ? async () => {} : await holdForeignSocket(socketPath, owned)
      try {
        await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
        if (!isPipe) await unlinkOwnedSocket(socketPath, owned)
      } finally {
        await restore()
      }
    },
  }
}

/** A unique throwaway address (dev and tests). The real daemon uses `ipcAddress('omnisd')`. */
export function defaultSocketPath(): string {
  const platform = currentPlatform()
  if (platform.os === 'win32') return `\\\\.\\pipe\\omnisd-${randomUUID()}`
  return `/tmp/omnisd-${platform.uid ?? 'user'}-${randomUUID()}.sock`
}

function parseLine(line: string): { method?: unknown; params?: unknown; id?: unknown } | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return typeof value === 'object' && value !== null ? value : undefined
  } catch {
    return undefined
  }
}

function isHello(line: string): boolean {
  return parseLine(line)?.method === IPC_HELLO_METHOD
}

function helloId(line: string): number | string | undefined {
  const id = parseLine(line)?.id
  return typeof id === 'number' || typeof id === 'string' ? id : undefined
}

function acceptHello(line: string, token: string): boolean {
  const message = parseLine(line)
  if (!message || message.method !== IPC_HELLO_METHOD) return false
  const params = message.params
  return typeof params === 'object' && params !== null && tokensMatch(token, (params as { token?: unknown }).token)
}

function write(socket: net.Socket, message: unknown): void {
  socket.write(`${JSON.stringify(message)}\n`)
}
