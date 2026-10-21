import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CapabilitySchema, ToolResultSchema } from '@omnis/capability-spec'
import { createLogger, type ToolDefinition } from '@omnis/shared'
import { createGateway, type Gateway } from './capabilities.js'
import { createConnectorRegistry } from './connector.js'
import { createMockConnector, mockProvider, type MockConnector } from './mock-provider.js'
import { createOAuthFlow } from './oauth.js'
import { createProviderRegistry } from './providers.js'
import { newExternalRecipients } from './recipients.js'
import { TokenManager } from './tokens.js'
import { startFakeOAuthServer, type FakeOAuthServer } from './testing/fake-oauth-server.js'
import { createMemorySecureStore } from './testing/memory-secure-store.js'

let server: FakeOAuthServer
let lines: string[]
let connector: MockConnector
let gateway: Gateway
let tokens: TokenManager

const recipientContext = { orgDomains: ['corp.test'], knownRecipients: ['friend@example.test'] }

async function connect(account = 'work') {
  const flow = createOAuthFlow({ providers, tokens })
  await flow.authorize({ provider: 'mock', account, openBrowser: async (u) => void (await fetch(u)) })
}
let providers: ReturnType<typeof createProviderRegistry>

beforeEach(async () => {
  server = await startFakeOAuthServer()
  lines = []
  providers = createProviderRegistry([mockProvider(server.baseUrl)])
  tokens = new TokenManager({ store: createMemorySecureStore(), providers })
  connector = createMockConnector()
  gateway = createGateway({
    connectors: createConnectorRegistry([connector]),
    tokens,
    recipientContext: () => recipientContext,
    logger: createLogger((l) => lines.push(l)),
  })
})
afterEach(async () => {
  await server.close()
})

const tool = (id: string): ToolDefinition => gateway.tools.find((t) => t.id === id)!
const live = (key?: string) => ({ dryRun: false, idempotencyKey: key, signal: undefined })
const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }
const base = { connector: 'mock', account: 'work' }

describe('capability contract', () => {
  it('declares send, search, label, react, status and presence with valid metadata', () => {
    expect(gateway.tools.map((t) => t.id).sort()).toEqual(['comms.account.status', 'comms.message.label', 'comms.message.react', 'comms.message.search', 'comms.message.send', 'comms.presence.set'])
    for (const t of gateway.tools) {
      expect(() =>
        CapabilitySchema.parse({ id: t.id, tier: t.tier, rungs: t.rungs, dry_run: t.dry_run, idempotency_key: t.idempotency_key, tier_escalation: t.tier_escalation }),
      ).not.toThrow()
      expect(() => t.args.toJSONSchema()).not.toThrow()
      if (t.tier >= 1) expect(t.dry_run).toBe(true)
    }
  })

  it('presence.set is tier 1 on rung T1 with dry_run and an idempotency key; a connector without presence is E_UNSUPPORTED', async () => {
    const p = tool('comms.presence.set')
    expect(p).toMatchObject({ tier: 1, rungs: ['T1'], dry_run: true })
    await connect()
    const out = await p.run({ ...base, status_text: 'hi' }, { dryRun: false, idempotencyKey: 'pk', signal: undefined })
    expect(out).toMatchObject({ ok: false, error: { code: 'E_UNSUPPORTED' } })
  })

  it('presence.set is tier 1 on rung T1 with dry_run and an idempotency key; a connector without presence is E_UNSUPPORTED', async () => {
    const p = tool('comms.presence.set')
    expect(p).toMatchObject({ tier: 1, rungs: ['T1'], dry_run: true })
    await connect()
    const out = await p.run({ ...base, status_text: 'hi' }, { dryRun: false, idempotencyKey: 'pk', signal: undefined })
    expect(out).toMatchObject({ ok: false, error: { code: 'E_UNSUPPORTED' } })
  })

  it('send is tier 2 and escalates to tier 3 on external_recipient', () => {
    expect(tool('comms.message.send').tier).toBe(2)
    expect(tool('comms.message.send').tier_escalation).toEqual([{ trigger: 'external_recipient', raise_to: 3 }])
    expect(tool('comms.message.search').tier).toBe(0)
    expect(tool('comms.message.label').tier).toBe(1)
    expect(tool('comms.message.react').tier).toBe(1)
  })

  it('finds only recipients that are outside the org and never written to', () => {
    expect(
      newExternalRecipients(['me@corp.test', 'friend@example.test', 'new@example.test', '@handle'], recipientContext),
    ).toEqual(['new@example.test', '@handle'])
  })
})

describe('send', () => {
  const args = { ...base, recipients: ['new@example.test', 'me@corp.test'], subject: 'Hi', body: 'hello' }

  it('dry run previews exact recipients and external flags without sending', async () => {
    await connect()
    const out = ToolResultSchema.parse(await tool('comms.message.send').run(args, dry))
    expect(out).toMatchObject({ ok: true, dry_run: true })
    expect(out.after).toMatchObject({ recipients: args.recipients, new_external_recipients: ['new@example.test'] })
    expect(connector.sendCalls()).toBe(0)
  })

  it('sends once per idempotency key and replays the same result on retry', async () => {
    await connect()
    const first = await tool('comms.message.send').run(args, live('k1'))
    const second = await tool('comms.message.send').run(args, live('k1'))
    expect(first.ok).toBe(true)
    expect(second).toEqual(first)
    expect(connector.sendCalls()).toBe(1)
    expect(first.undo_handle).toBeNull()
    expect(first.undo_unavailable_reason).toMatch(/cannot be recalled/)
  })

  it('refuses a live send without an idempotency key, and a reused key with other arguments (failure path)', async () => {
    await connect()
    expect(await tool('comms.message.send').run(args, live())).toMatchObject({ ok: false, error: { code: 'E_DENIED' } })
    await tool('comms.message.send').run(args, live('k2'))
    expect(await tool('comms.message.send').run({ ...args, body: 'different' }, live('k2'))).toMatchObject({ ok: false, error: { code: 'E_DENIED' } })
    expect(connector.sendCalls()).toBe(1)
  })

  it('returns E_DENIED when the account is not connected and never calls the connector (failure path)', async () => {
    const out = await tool('comms.message.send').run(args, live('k3'))
    expect(out).toMatchObject({ ok: false, error: { code: 'E_DENIED' } })
    expect(connector.sendCalls()).toBe(0)
  })

  it('rejects an unknown connector as E_UNSUPPORTED', async () => {
    const out = await tool('comms.message.send').run({ ...args, connector: 'nope' }, live('k4'))
    expect(out).toMatchObject({ ok: false, error: { code: 'E_UNSUPPORTED' } })
  })
})

describe('search, label, react, status', () => {
  it('marks search results untrusted', async () => {
    await connect()
    const out = await tool('comms.message.search').run({ ...base, query: 'lunch' }, live())
    expect(out.after).toMatchObject({ untrusted: true, items: [{ id: 'm2' }] })
  })

  it('labels with read-back and undoes through the handle', async () => {
    await connect()
    const out = await tool('comms.message.label').run({ ...base, message_id: 'm1', add: ['urgent'] }, live('l1'))
    expect(out).toMatchObject({ ok: true, before: { labels: [] }, after: { labels: ['urgent'] } })
    expect(out.undo_handle).toEqual(expect.any(String))
    const undone = await gateway.undo(out.undo_handle!)
    expect(undone.ok).toBe(true)
    const again = await tool('comms.message.label').run({ ...base, message_id: 'm1', add: ['x'] }, live('l2'))
    expect(again.before).toEqual({ labels: [] })
    expect((await gateway.undo(out.undo_handle!)).ok).toBe(false)
  })

  it('label and react dry runs change nothing', async () => {
    await connect()
    const l = await tool('comms.message.label').run({ ...base, message_id: 'm1', add: ['urgent'] }, dry)
    expect(l).toMatchObject({ ok: true, dry_run: true })
    const probe = await tool('comms.message.label').run({ ...base, message_id: 'm1', add: ['y'] }, live('l3'))
    expect(probe.before).toEqual({ labels: [] })
    const r = await tool('comms.message.react').run({ ...base, message_id: 'm1', reaction: 'thumbsup' }, dry)
    expect(r).toMatchObject({ ok: true, dry_run: true })
  })

  it('reacts with an undo handle that removes the reaction', async () => {
    await connect()
    const out = await tool('comms.message.react').run({ ...base, message_id: 'm1', reaction: 'thumbsup' }, live('r1'))
    expect(out).toMatchObject({ ok: true, after: { reacted: true } })
    expect((await gateway.undo(out.undo_handle!)).ok).toBe(true)
    const again = await tool('comms.message.react').run({ ...base, message_id: 'm1', reaction: 'thumbsup' }, live('r2'))
    expect(again.after).toMatchObject({ reacted: true })
  })

  it('status reports connection and the credential reference, never a token', async () => {
    const before = await tool('comms.account.status').run(base, live())
    expect(before.after).toMatchObject({ connected: false, credential: '{{cred:mock-work}}' })
    await connect()
    const after = await tool('comms.account.status').run(base, live())
    expect(after.after).toMatchObject({ connected: true, scopes: ['mail.read', 'mail.send'] })
    expect(JSON.stringify(after)).not.toContain('fake-access')
  })

  it('maps a connector crash to E_UNSUPPORTED with fixed text (failure path)', async () => {
    await connect()
    connector.search = async () => {
      throw new Error('boom Bearer fake-access-LEAK')
    }
    const out = await tool('comms.message.search').run({ ...base, query: 'x' }, live())
    expect(out).toMatchObject({ ok: false, error: { code: 'E_UNSUPPORTED' } })
    expect(JSON.stringify(out)).not.toContain('LEAK')
    expect(lines.join('\n')).not.toContain('LEAK')
  })
})

describe('Tokens never appear in logs, errors or results', () => {
  it('holds across every capability', async () => {
    await connect()
    const outputs = [
      await tool('comms.message.send').run({ ...base, recipients: ['a@corp.test'], body: 'x' }, live('z1')),
      await tool('comms.message.search').run({ ...base, query: 'lunch' }, live()),
      await tool('comms.message.label').run({ ...base, message_id: 'm1', add: ['a'] }, live('z2')),
      await tool('comms.message.react').run({ ...base, message_id: 'm1', reaction: 'ok' }, live('z3')),
      await tool('comms.account.status').run(base, live()),
      await tool('comms.message.send').run({ ...base, account: 'other', recipients: ['a@corp.test'], body: 'x' }, live('z4')),
    ]
    const all = JSON.stringify(outputs) + lines.join('\n')
    expect(all).not.toMatch(/fake-access|fake-refresh|fake-code/)
    expect(lines.length).toBeGreaterThan(0)
  })
})
