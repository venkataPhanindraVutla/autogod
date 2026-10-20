import net from 'node:net'
import type { IpcEvent } from './server.js'

interface RpcResponse {
  jsonrpc: '2.0'
  id: number | string | null
  result?: unknown
  error?: { code: number; message: string }
}

export async function rpcCall(socketPath: string, method: string, params?: unknown): Promise<unknown> {
  const id = 1
  const response = await roundTrip(socketPath, { jsonrpc: '2.0', id, method, params })
  if (response.error) {
    throw new Error(response.error.message)
  }
  return response.result
}

export function subscribe(
  socketPath: string,
  onEvent: (event: IpcEvent) => void,
): Promise<{ close: () => void }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let buffer = ''
    let settled = false
    socket.setEncoding('utf8')
    socket.on('error', (error) => {
      if (!settled) {
        settled = true
        reject(error)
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

function roundTrip(socketPath: string, request: unknown): Promise<RpcResponse> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.once('error', reject)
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
