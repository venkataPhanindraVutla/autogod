import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface Seen {
  method: string
  path: string
  query: URLSearchParams
  body: Record<string, unknown>
  authorization: string
}
export interface Reply {
  status?: number
  headers?: Record<string, string>
  json?: unknown
}
export type Handler = (req: Seen) => Reply

export interface Loopback {
  baseUrl: string
  seen: Seen[]
  close(): Promise<void>
}

/** 127.0.0.1-only HTTP server standing in for a chat service. */
export async function startLoopback(handler: Handler): Promise<Loopback> {
  const seen: Seen[] = []
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      let body: Record<string, unknown> = {}
      try {
        body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : {}
      } catch {
        body = {}
      }
      const entry: Seen = { method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, body, authorization: String(req.headers.authorization ?? '') }
      seen.push(entry)
      const reply = handler(entry)
      res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...reply.headers })
      res.end(reply.status === 204 ? undefined : JSON.stringify(reply.json ?? {}))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
