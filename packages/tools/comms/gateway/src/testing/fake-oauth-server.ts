import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeOAuthServer {
  baseUrl: string
  close(): Promise<void>
  /** Last authorization request's query, for assertions. */
  authRequests: URLSearchParams[]
  tokenRequests: URLSearchParams[]
  /** Behaviour switches. */
  options: {
    expiresIn: number
    rotateRefresh: boolean
    refreshError: string | null
    tamperState: boolean
    denyConsent: boolean
  }
}

/** Local stand-in for a provider: 127.0.0.1 only, no real network. */
export async function startFakeOAuthServer(): Promise<FakeOAuthServer> {
  const codes = new Map<string, { challenge: string; redirect: string }>()
  const refreshTokens = new Set<string>()
  let counter = 0
  const state: FakeOAuthServer = {
    baseUrl: '',
    authRequests: [],
    tokenRequests: [],
    options: { expiresIn: 3600, rotateRefresh: false, refreshError: null, tamperState: false, denyConsent: false },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/authorize') {
      state.authRequests.push(url.searchParams)
      const redirect = url.searchParams.get('redirect_uri') ?? ''
      const target = new URL(redirect)
      if (state.options.denyConsent) {
        target.searchParams.set('error', 'access_denied')
      } else {
        const code = `fake-code-${++counter}`
        codes.set(code, { challenge: url.searchParams.get('code_challenge') ?? '', redirect })
        target.searchParams.set('code', code)
      }
      target.searchParams.set('state', state.options.tamperState ? 'forged-state' : (url.searchParams.get('state') ?? ''))
      res.writeHead(302, { location: target.toString() }).end()
      return
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      let raw = ''
      req.on('data', (chunk: Buffer) => { raw += chunk.toString() })
      req.on('end', () => {
        const form = new URLSearchParams(raw)
        state.tokenRequests.push(form)
        const send = (status: number, body: unknown) =>
          res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
        if (form.get('grant_type') === 'authorization_code') {
          const entry = codes.get(form.get('code') ?? '')
          const verifier = form.get('code_verifier') ?? ''
          const challenge = createHash('sha256').update(verifier).digest('base64url')
          if (!entry || entry.challenge !== challenge || entry.redirect !== form.get('redirect_uri')) {
            send(400, { error: 'invalid_grant', error_description: 'secret-detail-should-not-leak' })
            return
          }
          codes.delete(form.get('code') ?? '')
          const refresh = `fake-refresh-${++counter}`
          refreshTokens.add(refresh)
          send(200, { access_token: `fake-access-${++counter}`, token_type: 'Bearer', expires_in: state.options.expiresIn, refresh_token: refresh, scope: 'mail.read mail.send' })
          return
        }
        if (form.get('grant_type') === 'refresh_token') {
          if (state.options.refreshError) {
            send(400, { error: state.options.refreshError, error_description: 'secret-detail-should-not-leak' })
            return
          }
          if (!refreshTokens.has(form.get('refresh_token') ?? '')) {
            send(400, { error: 'invalid_grant' })
            return
          }
          const body: Record<string, unknown> = { access_token: `fake-access-${++counter}`, token_type: 'Bearer', expires_in: state.options.expiresIn }
          if (state.options.rotateRefresh) {
            const next = `fake-refresh-${++counter}`
            refreshTokens.add(next)
            body.refresh_token = next
          }
          send(200, body)
          return
        }
        send(400, { error: 'unsupported_grant_type' })
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return state
}
