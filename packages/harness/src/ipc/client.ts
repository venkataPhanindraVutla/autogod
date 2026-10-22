import net from 'node:net'
import { parseTaskEvent, type TaskEvent } from './events.js'
import { IPC_METHODS, type IpcMethodName, type IpcParams, type IpcResult } from './methods.js'
import { IPC_HELLO_METHOD, type IpcEvent } from './server.js'

interface RpcResponse {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

/** A JSON-RPC error from the daemon. `data.code` carries the contract error code (E_DENIED, ...) when there is one. */
export class RpcError extends Error {
  readonly rpcCode: number
  readonly data: unknown

  constructor(error: { code: number; message: string; data?: unknown }) {
    super(error.message)
    this.name = 'RpcError'
    this.rpcCode = error.code
    this.data = error.data
  }

  get code(): string | undefined {
    const data = this.data
    if (typeof data === 'object' && data !== null && 'code' in data && typeof data.code === 'string') return data.code
    return undefined
  }
}

export interface ClientOptions {
  /** The shell's per-launch token. Default: `OMNIS_IPC_TOKEN`. Without one the client sends no hello (development only). */
  token?: string
}

let warnedNoToken = false

/** Opens the connection and, when there is a token, queues the `ipc.hello` notification first. */
function connect(socketPath: string, options: ClientOptions | undefined): net.Socket {
  const token = (options?.token ?? process.env.OMNIS_IPC_TOKEN) || undefined
  const socket = net.connect(socketPath)
  if (token) {
    socket.write(`${JSON.stringify({ jsonrpc: '2.0', method: IPC_HELLO_METHOD, params: { token } })}\n`)
  } else if (!warnedNoToken) {
    warnedNoToken = true
    process.emitWarning('OMNIS_IPC_TOKEN is not set: connecting to omnisd without a hello (development only)')
  }
  return socket
}

export async function rpcCall(socketPath: string, method: string, params?: unknown, options?: ClientOptions): Promise<unknown> {
  const id = 1
  const response = await roundTrip(socketPath, { jsonrpc: '2.0', id, method, params }, options)
  if (response.error) {
    throw new RpcError(response.error)
  }
  return response.result
}

/** Typed task API call: params are checked before they leave, the result after it arrives. */
export async function callMethod<M extends IpcMethodName>(
  socketPath: string,
  method: M,
  params: IpcParams<M>,
  options?: ClientOptions,
): Promise<IpcResult<M>> {
  const spec = IPC_METHODS[method]
  const sent = spec.params.parse(params)
  return spec.result.parse(await rpcCall(socketPath, method, sent, options)) as IpcResult<M>
}

/** Subscribe and receive only well-formed task events. */
export function subscribeTasks(
  socketPath: string,
  onEvent: (event: TaskEvent) => void,
  options?: ClientOptions,
): Promise<{ close: () => void }> {
  return subscribe(socketPath, (event) => {
    const parsed = parseTaskEvent(event)
    if (parsed) onEvent(parsed)
  }, options)
}

export function subscribe(
  socketPath: string,
  onEvent: (event: IpcEvent) => void,
  options?: ClientOptions,
): Promise<{ close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, options)
    let buffer = ''
    let settled = false
    socket.setEncoding('utf8')
    socket.on('error', (error) => {
      if (!settled) {
        settled = true
        reject(error)
      }
    })
    socket.on('close', () => {
      if (!settled) {
        settled = true
        reject(new Error('the daemon closed the connection'))
      }
    })
    socket.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim().length > 0) {
          const message = JSON.parse(line) as RpcResponse & { method?: string; params?: IpcEvent }
          if (!settled && message.id === 1) {
            if (message.error) {
              settled = true
              socket.end()
              reject(new Error(message.error.message))
              return
            }
            settled = true
            resolve({
              close() {
                socket.end()
              },
            })
          } else if (message.method === 'event' && message.params) {
            onEvent(message.params)
          }
        }
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('connect', () => {
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'subscribe' })}\n`)
    })
  })
}

function roundTrip(socketPath: string, request: unknown, options?: ClientOptions): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath, options)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.once('error', reject)
    // A daemon that rejects the hello closes without a reply.
    socket.once('close', () => reject(new Error('the daemon closed the connection')))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      socket.end()
      resolve(JSON.parse(buffer.slice(0, newline)) as RpcResponse)
    })
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`)
    })
  })
}
