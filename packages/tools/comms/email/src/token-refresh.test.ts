import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  TokenManager,
  createConnectorRegistry,
  createGateway,
  createMemorySecureStore,
  createOAuthFlow,
  createProviderRegistry,
  startFakeOAuthServer,
  type FakeOAuthServer,
  type Gateway,
} from '@omnis/comms-gateway'
import { createGmailConnector } from './gmail.js'
import { createGraphMailConnector } from './graph.js'
import { gmailProvider, graphMailProvider } from './providers.js'
import { createFakeGmail } from './testing/fake-gmail.js'
import { createFakeGraph } from './testing/fake-graph.js'

let server: FakeOAuthServer
let clock: number

beforeEach(async () => {
  server = await startFakeOAuthServer()
  clock = Date.now()
})
afterEach(async () => {
  await server.close()
})

const live = { dryRun: false, idempotencyKey: undefined, signal: undefined }

async function setup(kind: 'gmail' | 'graph_mail'): Promise<{ gateway: Gateway; fetchCount: () => number }> {
  const endpoints = { authorization_endpoint: `${server.baseUrl}/authorize`, token_endpoint: `${server.baseUrl}/token` }
  const provider = kind === 'gmail' ? gmailProvider('client-id', endpoints) : graphMailProvider('client-id', 'common', endpoints)
  const providers = createProviderRegistry([provider])
  const tokens = new TokenManager({ store: createMemorySecureStore(), providers, now: () => clock })
  await createOAuthFlow({ providers, tokens }).authorize({ provider: kind, account: 'work', openBrowser: async (u) => void (await fetch(u)) })
  const fake = kind === 'gmail' ? createFakeGmail() : createFakeGraph()
  fake.seed({ from: 'a@example.test', subject: 'Invoice one', text: 'pay' })
  const connector = kind === 'gmail' ? createGmailConnector({ fetch: fake.fetch }) : createGraphMailConnector({ fetch: fake.fetch })
  const gateway = createGateway({ connectors: createConnectorRegistry([connector]), tokens, recipientContext: () => ({ orgDomains: [], knownRecipients: [] }) })
  return { gateway, fetchCount: () => server.tokenRequests.filter((r) => r.get('grant_type') === 'refresh_token').length }
}

for (const kind of ['gmail', 'graph_mail'] as const) {
  describe(`token refresh: ${kind}`, () => {
    const search = (gateway: Gateway) =>
      gateway.tools.find((t) => t.id === 'comms.message.search')!.run({ connector: kind, account: 'work', query: 'invoice' }, live)

    it('an expired token refreshes once and the call succeeds', async () => {
      const { gateway, fetchCount } = await setup(kind)
      clock += 2 * 3600_000
      const first = await search(gateway)
      expect(first.ok).toBe(true)
      expect(fetchCount()).toBe(1)
      const second = await search(gateway)
      expect(second.ok).toBe(true)
      expect(fetchCount()).toBe(1)
    })

    it('invalid_grant returns E_DENIED with a reconnect explanation (failure path)', async () => {
      const { gateway } = await setup(kind)
      server.options.refreshError = 'invalid_grant'
      clock += 2 * 3600_000
      const out = await search(gateway)
      expect(out).toMatchObject({ ok: false, error: { code: 'E_DENIED' } })
      expect(out.error?.explanation).toMatch(/reconnect/)
      expect(JSON.stringify(out)).not.toMatch(/fake-refresh|secret-detail/)
    })
  })
}
