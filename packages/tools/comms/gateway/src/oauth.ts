import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Logger } from '@omnis/shared'
import { GatewayError } from './errors.js'
import { codeChallengeS256, createCodeVerifier, createState, statesMatch } from './pkce.js'
import type { ProviderRegistry } from './providers.js'
import type { TokenManager } from './tokens.js'

export interface AuthorizeOptions {
  provider: string
  account: string
  /** Opens the consent URL in the user's browser. Injected; tests never launch one. */
  openBrowser: (url: string) => Promise<void> | void
  signal?: AbortSignal
  timeoutMs?: number
}

export interface OAuthDeps {
  providers: ProviderRegistry
  tokens: TokenManager
  logger?: Logger
}

const PAGE = '<!doctype html><title>Omnis</title><p>You can close this tab and return to Omnis.</p>'

/**
 * Authorization-code flow with PKCE (RFC 7636, RFC 8252). The redirect
 * target is a one-shot server on 127.0.0.1 with an OS-assigned port, so no
 * other host can receive the code. The state value is checked before the
 * code is used.
 */
export function createOAuthFlow(deps: OAuthDeps) {
  return {
    async authorize(options: AuthorizeOptions): Promise<void> {
      const provider = deps.providers.get(options.provider)
      // Validates the account label before any socket is opened.
      deps.tokens.credentialName(provider.id, options.account)
      const verifier = createCodeVerifier()
      const state = createState()
      const timeoutMs = options.timeoutMs ?? 120_000

      const listener = await listen(state, timeoutMs, options.signal)
      try {
        const url = new URL(provider.authorization_endpoint)
        const params: Record<string, string> = {
          ...provider.extra_authorization_params,
          response_type: 'code',
          client_id: provider.client_id,
          redirect_uri: listener.redirectUri,
          scope: provider.scopes.join(provider.scope_separator),
          state,
          code_challenge: codeChallengeS256(verifier),
          code_challenge_method: 'S256',
        }
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v)
        // Failures in opening the browser must not leave the server listening.
        const opened = Promise.resolve(options.openBrowser(url.toString()))
        const [code] = await Promise.all([listener.code, opened])
        const grant = await deps.tokens.tokenRequest(
          provider,
          {
            grant_type: 'authorization_code',
            code,
            redirect_uri: listener.redirectUri,
            client_id: provider.client_id,
            code_verifier: verifier,
          },
          options.signal,
        )
        await deps.tokens.saveGrant(provider.id, options.account, grant, options.signal)
        deps.logger?.info('gateway.oauth.authorized', { provider: provider.id, account: options.account })
      } catch (error) {
        deps.logger?.error('gateway.oauth.failed', {
          provider: provider.id,
          code: error instanceof GatewayError ? error.code : 'E_UNSUPPORTED',
        })
        throw error
      } finally {
        listener.close()
      }
    },
  }
}

interface Listener {
  redirectUri: string
  code: Promise<string>
  close(): void
}

async function listen(state: string, timeoutMs: number, signal?: AbortSignal): Promise<Listener> {
  let settle!: { resolve: (code: string) => void; reject: (error: GatewayError) => void }
  const code = new Promise<string>((resolve, reject) => {
    settle = { resolve, reject }
  })
  // The promise may reject before anything awaits it (browser open still pending).
  code.catch(() => {})
  let host = ''
  const server: Server = createServer((req, res) => {
    res.setHeader('cache-control', 'no-store')
    if (!hostIsLoopback(req, host)) {
      res.writeHead(400).end()
      return
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      res.writeHead(404).end()
      return
    }
    const oauthError = url.searchParams.get('error')
    const received = url.searchParams.get('state')
    const authCode = url.searchParams.get('code')
    // State first: an unauthenticated callback must not be able to report the user's denial or inject a code.
    if (received === null || !statesMatch(state, received)) {
      res.writeHead(400).end()
      settle.reject(new GatewayError('E_DENIED', 'authorization callback state did not match'))
      return
    }
    if (oauthError !== null) {
      res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE)
      settle.reject(new GatewayError('E_DENIED', 'authorization was refused by the user or provider'))
      return
    }
    if (!authCode) {
      res.writeHead(400).end()
      settle.reject(new GatewayError('E_DENIED', 'authorization callback carried no code'))
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' }).end(PAGE)
    settle.resolve(authCode)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new GatewayError('E_UNSUPPORTED', 'could not open the loopback listener')))
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  host = `127.0.0.1:${port}`

  const timer = setTimeout(() => settle.reject(new GatewayError('E_TIMEOUT', 'authorization was not completed in time')), timeoutMs)
  const onAbort = () => settle.reject(new GatewayError('E_TIMEOUT', 'authorization was cancelled'))
  if (signal?.aborted) onAbort()
  else signal?.addEventListener('abort', onAbort, { once: true })

  return {
    redirectUri: `http://${host}/callback`,
    code,
    close() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      server.closeAllConnections()
      server.close()
    },
  }
}

/** Rejects DNS-rebinding requests: the Host header must be the exact loopback address. */
function hostIsLoopback(req: IncomingMessage, expected: string): boolean {
  return req.headers.host === expected
}
