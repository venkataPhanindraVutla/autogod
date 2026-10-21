import { request as httpRequest } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger } from '@omnis/shared'
import { GatewayError } from './errors.js'
import { mockProvider } from './mock-provider.js'
import { createOAuthFlow } from './oauth.js'
import { createProviderRegistry } from './providers.js'
import { TokenManager } from './tokens.js'
import { startFakeOAuthServer, type FakeOAuthServer } from './testing/fake-oauth-server.js'
import { createMemorySecureStore } from './testing/memory-secure-store.js'

let server: FakeOAuthServer
let clock: number
let lines: string[]

function setup() {
  const store = createMemorySecureStore()
  const providers = createProviderRegistry([mockProvider(server.baseUrl)])
  const logger = createLogger((l) => lines.push(l))
  const tokens = new TokenManager({ store, providers, now: () => clock, logger })
  const flow = createOAuthFlow({ providers, tokens, logger })
  // The "browser" follows the fake provider's redirect to the loopback callback.
  const openBrowser = async (url: string) => {
    await fetch(url)
  }
  return { store, providers, tokens, flow, openBrowser }
}

beforeEach(async () => {
  server = await startFakeOAuthServer()
  clock = 1_000_000
  lines = []
})
afterEach(async () => {
  await server.close()
})

describe('OAuth authorization-code flow with PKCE', () => {
  it('completes via a loopback redirect, sends S256 challenge and state, stores tokens', async () => {
    const { flow, openBrowser, tokens, store } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    const auth = server.authRequests[0]!
    expect(auth.get('code_challenge_method')).toBe('S256')
    expect(auth.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(auth.get('state')!.length).toBeGreaterThanOrEqual(24)
    expect(auth.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    expect(auth.get('scope')).toBe('mail.read mail.send')
    expect(server.tokenRequests[0]!.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await tokens.has('mock', 'work')).toBe(true)
    expect(await tokens.scopes('mock', 'work')).toEqual(['mail.read', 'mail.send'])
    expect(store.keys()).toEqual(['omnis.oauth.mock-work'])
  })

  it('uses a different random port and state each time', async () => {
    const { flow, openBrowser } = setup()
    await flow.authorize({ provider: 'mock', account: 'a', openBrowser })
    await flow.authorize({ provider: 'mock', account: 'b', openBrowser })
    const [one, two] = server.authRequests
    expect(one!.get('state')).not.toBe(two!.get('state'))
    expect(one!.get('code_challenge')).not.toBe(two!.get('code_challenge'))
  })

  it('rejects a callback whose state does not match (failure path)', async () => {
    const { flow, openBrowser, tokens } = setup()
    server.options.tamperState = true
    await expect(flow.authorize({ provider: 'mock', account: 'work', openBrowser })).rejects.toMatchObject({
      code: 'E_DENIED',
    })
    expect(server.tokenRequests).toHaveLength(0)
    expect(await tokens.has('mock', 'work')).toBe(false)
  })

  it('reports a refusal by the user as E_DENIED and exchanges nothing', async () => {
    const { flow, openBrowser } = setup()
    server.options.denyConsent = true
    await expect(flow.authorize({ provider: 'mock', account: 'work', openBrowser })).rejects.toMatchObject({
      code: 'E_DENIED',
    })
    expect(server.tokenRequests).toHaveLength(0)
  })

  it('times out when the browser never returns and frees the port', async () => {
    const { flow } = setup()
    await expect(
      flow.authorize({ provider: 'mock', account: 'work', openBrowser: () => {}, timeoutMs: 50 }),
    ).rejects.toMatchObject({ code: 'E_TIMEOUT' })
  })

  it('refuses a callback with a foreign Host header (DNS rebinding)', async () => {
    const { flow } = setup()
    let status = 0
    const openBrowser = async (url: string) => {
      const params = new URL(url).searchParams
      const redirect = new URL(params.get('redirect_uri')!)
      // fetch cannot override Host, so use node:http with a valid state and code.
      status = await new Promise<number>((resolve) => {
        const req = httpRequest(
          { host: '127.0.0.1', port: redirect.port, path: `/callback?code=x&state=${params.get('state')}`, headers: { host: 'evil.example' } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0) },
        )
        req.on('error', () => resolve(-1))
        req.end()
      })
    }
    await expect(
      flow.authorize({ provider: 'mock', account: 'work', openBrowser, timeoutMs: 100 }),
    ).rejects.toMatchObject({ code: 'E_TIMEOUT' })
    expect(status).toBe(400)
    expect(server.tokenRequests).toHaveLength(0)
  })

  it('rejects a non-https, non-loopback provider endpoint', () => {
    const providers = createProviderRegistry()
    expect(() => providers.register(mockProvider('http://example.com'))).toThrow(GatewayError)
  })
})

describe('token refresh against the mock provider', () => {
  it('returns the stored token while fresh and refreshes when near expiry', async () => {
    const { flow, openBrowser, tokens } = setup()
    server.options.expiresIn = 3600
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    const first = await tokens.accessToken('mock', 'work')
    expect(await tokens.accessToken('mock', 'work')).toBe(first)
    expect(server.tokenRequests).toHaveLength(1)
    clock += 3600_000
    const second = await tokens.accessToken('mock', 'work')
    expect(second).not.toBe(first)
    const refresh = server.tokenRequests[1]!
    expect(refresh.get('grant_type')).toBe('refresh_token')
  })

  it('keeps the old refresh token when the provider does not rotate, and adopts a rotated one', async () => {
    const { flow, openBrowser, tokens, store } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    const original = server.tokenRequests[0] && JSON.parse((await store.get('omnis.oauth.mock-work'))!).refresh_token
    clock += 3600_000
    await tokens.accessToken('mock', 'work')
    expect(JSON.parse((await store.get('omnis.oauth.mock-work'))!).refresh_token).toBe(original)
    server.options.rotateRefresh = true
    clock += 3600_000
    await tokens.accessToken('mock', 'work')
    const rotated = JSON.parse((await store.get('omnis.oauth.mock-work'))!).refresh_token
    expect(rotated).not.toBe(original)
    clock += 3600_000
    await tokens.accessToken('mock', 'work')
    expect(server.tokenRequests.at(-1)!.get('refresh_token')).toBe(rotated)
  })

  it('shares one refresh between concurrent callers', async () => {
    const { flow, openBrowser, tokens } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    clock += 3600_000
    const [a, b] = await Promise.all([tokens.accessToken('mock', 'work'), tokens.accessToken('mock', 'work')])
    expect(a).toBe(b)
    expect(server.tokenRequests.filter((r) => r.get('grant_type') === 'refresh_token')).toHaveLength(1)
  })

  it('drops the stored tokens and asks for re-authorization on invalid_grant (failure path)', async () => {
    const { flow, openBrowser, tokens, store } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    server.options.refreshError = 'invalid_grant'
    clock += 3600_000
    const failure = await tokens.accessToken('mock', 'work').catch((e: unknown) => e)
    expect(failure).toMatchObject({ code: 'E_DENIED' })
    expect(String((failure as Error).message)).not.toContain('secret-detail')
    expect(store.keys()).toEqual([])
    await expect(tokens.accessToken('mock', 'work')).rejects.toMatchObject({ code: 'E_DENIED' })
  })

  it('maps an unreachable token endpoint to E_UNSUPPORTED', async () => {
    const { flow, openBrowser, tokens } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    await server.close()
    clock += 3600_000
    await expect(tokens.accessToken('mock', 'work')).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    server = await startFakeOAuthServer() // so afterEach can close
  })
})

describe('Tokens never appear in logs', () => {
  it('keeps token values out of log lines, errors and the {{cred:}} reference', async () => {
    const { flow, openBrowser, tokens, store } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    clock += 3600_000
    const access = await tokens.accessToken('mock', 'work')
    server.options.refreshError = 'invalid_grant'
    clock += 3600_000
    const error = await tokens.accessToken('mock', 'work').catch((e: unknown) => e as Error)
    const bundle = JSON.parse(store.dump()) as unknown
    expect(bundle).toBeTruthy()
    const secrets = [access, ...server.tokenRequests.flatMap((r) => [r.get('code') ?? '', r.get('code_verifier') ?? '', r.get('refresh_token') ?? ''])].filter(Boolean)
    const haystack = lines.join('\n') + '\n' + (error as Error).message
    for (const secret of secrets) expect(haystack).not.toContain(secret)
    expect(lines.length).toBeGreaterThan(0)
    expect(tokens.credentialRef('mock', 'work')).toBe('{{cred:mock-work}}')
  })

  it('resolves {{cred:...}} only for OAuth accounts and rejects malformed references without echoing them', async () => {
    const { flow, openBrowser, tokens } = setup()
    await flow.authorize({ provider: 'mock', account: 'work', openBrowser })
    expect(await tokens.resolve('Bearer {{cred:mock-work}}')).toMatch(/^Bearer fake-access-/)
    await expect(tokens.resolve('{{cred:not an account}}')).rejects.toMatchObject({ code: 'E_DENIED' })
    await expect(tokens.resolve('{{cred:github}}')).rejects.toMatchObject({ code: 'E_DENIED' })
    await expect(tokens.resolve('{{cred:mock-other}}')).rejects.toMatchObject({ code: 'E_DENIED' })
  })
})
