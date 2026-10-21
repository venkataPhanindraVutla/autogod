import { z } from 'zod'
import type { Logger } from '@omnis/shared'
import { GatewayError, isAbortError } from './errors.js'
import { AccountSchema, type Provider, type ProviderRegistry } from './providers.js'
import type { SecureStore } from './secure-store.js'

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>

const BundleSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  /** Epoch ms; null when the provider gave no lifetime. */
  expires_at: z.number().nullable(),
  scope: z.string(),
})
type Bundle = z.infer<typeof BundleSchema>

const GrantSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().refine((v) => v.toLowerCase() === 'bearer', 'bearer tokens only'),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
})

const REF = /\{\{cred:([^}]*)\}\}/g
/** Same shape as the harness broker's names; kept local because tools never import harness. */
const CRED_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/
const STORE_PREFIX = 'omnis.oauth.'
/** Refresh slightly early so a token does not expire mid-request. */
const SKEW_MS = 60_000
const REQUEST_TIMEOUT_MS = 15_000

export interface TokenManagerDeps {
  store: SecureStore
  providers: ProviderRegistry
  fetch?: FetchLike
  now?: () => number
  logger?: Logger
}

/**
 * Owns token bundles. The bundle is stored under a namespaced key, so the
 * harness credential broker can never resolve `{{cred:google-work}}` to it.
 * Only `resolve` hands out an access token, and only to connector code.
 */
export class TokenManager {
  private readonly store: SecureStore
  private readonly providers: ProviderRegistry
  private readonly fetchImpl: FetchLike
  private readonly now: () => number
  private readonly logger: Logger | undefined
  private readonly inflight = new Map<string, Promise<string>>()

  constructor(deps: TokenManagerDeps) {
    this.store = deps.store
    this.providers = deps.providers
    this.fetchImpl = deps.fetch ?? ((url, init) => fetch(url, init))
    this.now = deps.now ?? Date.now
    this.logger = deps.logger
  }

  credentialName(providerId: string, account: string): string {
    const name = `${providerId}-${account}`
    if (!CRED_NAME.test(name) || !AccountSchema.safeParse(account).success) {
      throw new GatewayError('E_DENIED', 'account is not a valid credential label')
    }
    this.providers.get(providerId)
    return name
  }

  /** The only token form that may appear in prompts, logs or results. */
  credentialRef(providerId: string, account: string): string {
    return `{{cred:${this.credentialName(providerId, account)}}}`
  }

  async has(providerId: string, account: string, signal?: AbortSignal): Promise<boolean> {
    return (await this.load(providerId, account, signal)) !== null
  }

  async scopes(providerId: string, account: string, signal?: AbortSignal): Promise<string[]> {
    const bundle = await this.load(providerId, account, signal)
    return bundle ? bundle.scope.split(/\s+/).filter(Boolean) : []
  }

  async revoke(providerId: string, account: string, signal?: AbortSignal): Promise<void> {
    await this.store.delete(this.key(providerId, account), signal)
    this.logger?.info('gateway.tokens.removed', { provider: providerId, account })
  }

  /** Store the result of a code exchange. Used by the authorization flow. */
  async saveGrant(providerId: string, account: string, rawGrant: unknown, signal?: AbortSignal): Promise<void> {
    const bundle = this.bundleFromGrant(this.unwrap(providerId, rawGrant), undefined)
    await this.store.set(this.key(providerId, account), JSON.stringify(bundle), signal)
    this.logger?.info('gateway.tokens.stored', { provider: providerId, account })
  }

  /**
   * Replaces each `{{cred:provider-account}}` with a fresh access token.
   * Anything else inside the braces is refused without echoing it.
   */
  async resolve(text: string, signal?: AbortSignal): Promise<string> {
    const names = new Set<string>()
    for (const match of text.matchAll(new RegExp(REF.source, 'g'))) {
      const inner = match[1] ?? ''
      if (!CRED_NAME.test(inner)) throw new GatewayError('E_DENIED', 'malformed credential reference')
      names.add(inner)
    }
    const values = new Map<string, string>()
    for (const name of names) {
      const cut = name.indexOf('-')
      if (cut < 1) throw new GatewayError('E_DENIED', 'credential reference is not an OAuth account')
      values.set(name, await this.accessToken(name.slice(0, cut), name.slice(cut + 1), signal))
    }
    return text.replace(new RegExp(REF.source, 'g'), (_full, inner: string) => values.get(inner) ?? '')
  }

  /** Valid access token for the account, refreshing once if it is near expiry. */
  accessToken(providerId: string, account: string, signal?: AbortSignal): Promise<string> {
    const key = this.key(providerId, account)
    const pending = this.inflight.get(key)
    if (pending) return pending
    const run = this.accessTokenUncached(providerId, account, signal).finally(() => {
      this.inflight.delete(key)
    })
    this.inflight.set(key, run)
    return run
  }

  private async accessTokenUncached(providerId: string, account: string, signal?: AbortSignal): Promise<string> {
    const bundle = await this.load(providerId, account, signal)
    if (!bundle) throw new GatewayError('E_DENIED', 'account is not connected; authorization required')
    if (bundle.expires_at === null || bundle.expires_at - SKEW_MS > this.now()) return bundle.access_token
    if (!bundle.refresh_token) {
      throw new GatewayError('E_DENIED', 'access token expired and no refresh token; re-authorization required')
    }
    const provider = this.providers.get(providerId)
    let grant: unknown
    try {
      grant = await this.tokenRequest(
        provider,
        { grant_type: 'refresh_token', refresh_token: bundle.refresh_token, client_id: provider.client_id },
        signal,
      )
    } catch (error) {
      if (error instanceof GatewayError && error.code === 'E_DENIED') {
        // invalid_grant: the refresh token is revoked or expired. Keeping it only retries a dead token.
        await this.store.delete(this.key(providerId, account), signal)
        this.logger?.error('gateway.tokens.refresh_denied', { provider: providerId, account })
        throw new GatewayError('E_DENIED', 'authorization was revoked or has expired; reconnect the account')
      }
      throw error
    }
    // Providers may rotate the refresh token; if they do not, keep the old one.
    const next = this.bundleFromGrant(this.unwrap(providerId, grant), bundle)
    await this.store.set(this.key(providerId, account), JSON.stringify(next), signal)
    this.logger?.info('gateway.tokens.refreshed', { provider: providerId, account })
    return next.access_token
  }

  /** POST to the token endpoint. Returns the raw JSON; throws fixed-text errors only. */
  async tokenRequest(provider: Provider, params: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const body = new URLSearchParams(params)
    if (provider.client_secret_cred) {
      const secret = await this.store.get(`${STORE_PREFIX}client.${provider.client_secret_cred}`, signal)
      if (secret === null) throw new GatewayError('E_DENIED', 'client secret is not configured')
      body.set('client_secret', secret)
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    let response: Response
    try {
      response = await this.fetchImpl(provider.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: 'error',
      })
    } catch (error) {
      if (isAbortError(error)) throw new GatewayError('E_TIMEOUT', 'token endpoint did not answer in time')
      throw new GatewayError('E_UNSUPPORTED', 'token endpoint unreachable')
    }
    let json: unknown = null
    try {
      json = await response.json()
    } catch {
      json = null
    }
    if (!response.ok) {
      const code = (json as { error?: unknown } | null)?.error
      const label = typeof code === 'string' && /^[a-z_]{1,40}$/.test(code) ? code : 'unknown'
      if (response.status >= 500) throw new GatewayError('E_UNSUPPORTED', `token endpoint failed (status ${response.status})`)
      throw new GatewayError('E_DENIED', `token endpoint refused the request (${label})`)
    }
    return json
  }

  /** Providers such as Slack nest the user grant under a key; that grant has no token_type, which is bearer by definition there. */
  private unwrap(providerId: string, raw: unknown): unknown {
    const path = this.providers.get(providerId).token_path
    if (!path) return raw
    const inner = (raw as Record<string, unknown> | null)?.[path]
    if (typeof inner !== 'object' || inner === null) return null
    return { token_type: 'bearer', ...(inner as Record<string, unknown>) }
  }

  private bundleFromGrant(raw: unknown, previous: Bundle | undefined): Bundle {
    const parsed = GrantSchema.safeParse(raw)
    if (!parsed.success) throw new GatewayError('E_UNSUPPORTED', 'token endpoint returned an unusable response')
    const grant = parsed.data
    const refresh = grant.refresh_token ?? previous?.refresh_token
    return {
      access_token: grant.access_token,
      ...(refresh ? { refresh_token: refresh } : {}),
      expires_at: grant.expires_in === undefined ? null : this.now() + grant.expires_in * 1000,
      scope: grant.scope ?? previous?.scope ?? '',
    }
  }

  private key(providerId: string, account: string): string {
    return `${STORE_PREFIX}${this.credentialName(providerId, account)}`
  }

  private async load(providerId: string, account: string, signal?: AbortSignal): Promise<Bundle | null> {
    const raw = await this.store.get(this.key(providerId, account), signal)
    if (raw === null) return null
    try {
      return BundleSchema.parse(JSON.parse(raw))
    } catch {
      throw new GatewayError('E_DENIED', 'stored token is unreadable; re-authorization required')
    }
  }
}
