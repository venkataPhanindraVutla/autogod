import { testGrant } from '@omnis/shared/testing/grant'
import { createHash } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CapabilitySchema, ToolResultSchema } from '@omnis/capability-spec'
import { createLogger, type ToolDefinition } from '@omnis/shared'
import { MAX_ATTACHMENT_BYTES, resolveAttachments } from './attachments.js'
import { createGateway, type Gateway } from './capabilities.js'
import { openSendJournal } from './send-journal.js'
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
/** The executor's grant after a click, covering an external recipient. */
const live = (key?: string) => ({ dryRun: false, idempotencyKey: key, grant: testGrant({ triggers: ['external_recipient'] }), signal: undefined })
const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }
const base = { connector: 'mock', account: 'work' }

describe('capability contract', () => {
  it('declares send, search, label, react, draft, status and presence with valid metadata', () => {
    expect(gateway.tools.map((t) => t.id).sort()).toEqual(['comms.account.status', 'comms.message.draft', 'comms.message.label', 'comms.message.react', 'comms.message.search', 'comms.message.send', 'comms.presence.set'])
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
  it('ADR-0011: a grant below tier 3 refuses an external recipient with required_tier, voice never covers tier 3, a reserved key is rejected, and a dry run reports the tier', async () => {
    await connect()
    const send = tool('comms.message.send')
    const external = { ...base, recipients: ['stranger@elsewhere.test'], body: 'x' }
    const low = await send.run(external, { dryRun: false, idempotencyKey: 'g1', grant: testGrant({ tier: 2, method: 'notify' }), signal: undefined })
    expect(low).toMatchObject({ ok: false, error: { code: 'E_DENIED', required_tier: 3, required_triggers: ['external_recipient'] } })
    const voice = await send.run(external, { dryRun: false, idempotencyKey: 'g2', grant: testGrant({ method: 'voice', triggers: ['external_recipient'] }), signal: undefined })
    expect(voice).toMatchObject({ ok: false, error: { code: 'E_DENIED', required_tier: 3 } })
    const none = await send.run(external, { dryRun: false, idempotencyKey: 'g3', signal: undefined })
    expect(none.error?.code).toBe('E_DENIED')
    expect(connector.sendCalls()).toBe(0)
    const reserved = await send.run({ ...external, resend_confirmed: true }, live('g4')).catch((error: unknown) => error)
    expect(reserved).toBeInstanceOf(Error)
    const preview = await send.run(external, dry)
    expect(preview).toMatchObject({ ok: true, required_tier: 3, required_triggers: ['external_recipient'] })
    const internal = await send.run({ ...base, recipients: ['a@corp.test'], body: 'x' }, dry)
    expect(internal).toMatchObject({ ok: true, required_tier: 2, required_triggers: [] })
  })

  const args = { ...base, recipients: ['new@example.test', 'me@corp.test'], subject: 'Hi', body: 'hello' }

  it('dry run previews exact recipients and external flags without sending', async () => {
    await connect()
    const out = ToolResultSchema.parse(await tool('comms.message.send').run(args, dry))
    expect(out).toMatchObject({ ok: true, dry_run: true })
    expect(out.after).toMatchObject({ recipients: args.recipients, new_external_recipients: ['new@example.test'] })
    expect(connector.sendCalls()).toBe(0)
  })

  it('a new external recipient needs a tier-3 click: the preview reports it and a lesser grant is refused before sending (review 2026-10-23)', async () => {
    await connect()
    const preview = ToolResultSchema.parse(await tool('comms.message.send').run(args, dry))
    expect(preview).toMatchObject({ required_tier: 3, required_triggers: ['external_recipient'] })
    const tier2 = { ...live('ext-1'), grant: { ...live('ext-1').grant, tier: 2 as const, triggers: [], method: 'notify' as const } }
    const voice = { ...live('ext-2'), grant: { ...live('ext-2').grant, method: 'voice' as const } }
    const none = { dryRun: false, idempotencyKey: 'ext-3', signal: undefined }
    for (const ctx of [tier2, voice, none]) {
      const out = await tool('comms.message.send').run(args, ctx)
      expect(out).toMatchObject({ ok: false, error: { code: 'E_DENIED', required_tier: 3, required_triggers: ['external_recipient'] } })
    }
    expect(connector.sendCalls()).toBe(0)
    // The refusal happened before the journal, so the confirmed retry with the same key is a first send, not "may have been sent".
    expect(await tool('comms.message.send').run(args, live('ext-1'))).toMatchObject({ ok: true })
    expect(connector.sendCalls()).toBe(1)
  })

  it('an internal or known recipient needs no tier-3 grant', async () => {
    await connect()
    const internal = { ...args, recipients: ['me@corp.test', 'friend@example.test'] }
    const preview = ToolResultSchema.parse(await tool('comms.message.send').run(internal, dry))
    // Every dry run reports its tier now (T-025); an internal send stays at the base tier 2 with no trigger.
    expect(preview).toMatchObject({ required_tier: 2, required_triggers: [] })
    const notify = { ...live('int-1'), grant: { ...live('int-1').grant, tier: 2 as const, triggers: [], method: 'notify' as const } }
    expect(await tool('comms.message.send').run(internal, notify)).toMatchObject({ ok: true })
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

describe('T-211 additions: draft, durable journal, attachments, untrusted tag', () => {
  const draftArgs = { ...base, recipients: ['new@example.test'], subject: 'Report', body: 'secret-body-text' }

  it('comms.message.draft is tier 1 with rung T1 and dry_run', () => {
    expect(tool('comms.message.draft')).toMatchObject({ tier: 1, rungs: ['T1'], dry_run: true })
  })

  it('draft dry run previews, live draft saves without sending, undo deletes it', async () => {
    await connect()
    expect(await tool('comms.message.draft').run(draftArgs, dry)).toMatchObject({ ok: true, dry_run: true })
    expect(connector.drafts.size).toBe(0)
    const out = await tool('comms.message.draft').run(draftArgs, live('d1'))
    expect(out.ok).toBe(true)
    expect(connector.drafts.size).toBe(1)
    expect(connector.sendCalls()).toBe(0)
    expect((await gateway.undo(out.undo_handle!)).ok).toBe(true)
    expect(connector.drafts.size).toBe(0)
  })

  it('draft without an idempotency key is refused, and a connector without drafts is E_UNSUPPORTED (failure path)', async () => {
    await connect()
    expect(await tool('comms.message.draft').run(draftArgs, live())).toMatchObject({ ok: false, error: { code: 'E_DENIED' } })
    delete (connector as { draft?: unknown }).draft
    expect(await tool('comms.message.draft').run(draftArgs, live('d2'))).toMatchObject({ ok: false, error: { code: 'E_UNSUPPORTED' } })
  })

  it('search results carry the connector content source, defaulting to tool_output', async () => {
    await connect()
    const out = ToolResultSchema.parse(await tool('comms.message.search').run({ ...base, query: 'lunch' }, live()))
    expect(out.untrusted).toEqual({ source: 'tool_output' })
  })

  it('logs carry neither bodies nor addresses', async () => {
    await connect()
    await tool('comms.message.draft').run(draftArgs, live('d3'))
    await tool('comms.message.send').run({ ...draftArgs, body: 'secret-body-text' }, live('s9'))
    expect(lines.join('\n')).not.toMatch(/secret-body-text|new@example\.test/)
  })
})

describe('T-211 send journal and attachments', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'omnis-journal-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const input = { capability: 'comms.message.send', key: 'k', connector: 'mock', account: 'work', fingerprint: 'f1' }

  it('writes pending before any provider call, keeps it across reopen, and the file is 0600', () => {
    const journal = openSendJournal({ dir })
    const first = journal.begin(input)
    expect(first).toMatchObject({ created: true, entry: { state: 'pending' } })
    journal.close()
    expect(statSync(path.join(dir, 'send-journal.sqlite')).mode & 0o777).toBe(0o600)
    const reopened = openSendJournal({ dir })
    const again = reopened.begin(input)
    expect(again.created).toBe(false)
    expect(again.entry.client_id).toBe(first.entry.client_id)
    reopened.complete(input.capability, input.key, { message_id: 'm1' })
    expect(reopened.begin(input).entry).toMatchObject({ state: 'sent', outcome: { message_id: 'm1' } })
    reopened.close()
  })

  it('crash after the provider accepted resumes to exactly one send and finds it by client id', async () => {
    await connect()
    const real = openSendJournal({ dir })
    const crashing = { ...real, begin: real.begin, complete: () => { throw new Error('crash') }, close: real.close }
    const mk = (journal: typeof real) =>
      createGateway({ connectors: createConnectorRegistry([connector]), tokens, recipientContext: () => recipientContext, journal })
    const args = { ...base, recipients: ['a@corp.test'], body: 'x' }
    const first = await mk(crashing).tools.find((t) => t.id === 'comms.message.send')!.run(args, live('c1'))
    expect(first.ok).toBe(false)
    expect(connector.sendCalls()).toBe(1)
    const second = await mk(real).tools.find((t) => t.id === 'comms.message.send')!.run(args, live('c1'))
    expect(second).toMatchObject({ ok: true, after: { message_id: 'sent-1' } })
    expect(connector.sendCalls()).toBe(1)
    real.close()
  })

  it('two sends with different per-call keys and bodies both go out, journalled under their own keys (ADR-0011)', async () => {
    await connect()
    const real = openSendJournal({ dir })
    const g = createGateway({ connectors: createConnectorRegistry([connector]), tokens, recipientContext: () => recipientContext, journal: real })
    const send = g.tools.find((t) => t.id === 'comms.message.send')!
    const first = await send.run({ ...base, recipients: ['a@corp.test'], body: 'one' }, live('key-one'))
    const second = await send.run({ ...base, recipients: ['a@corp.test'], body: 'two' }, live('key-two'))
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(connector.sendCalls()).toBe(2)
    // The same call replays from the journal and sends nothing more.
    expect(await send.run({ ...base, recipients: ['a@corp.test'], body: 'two' }, live('key-two'))).toEqual(second)
    expect(connector.sendCalls()).toBe(2)
    real.close()
  })

  it('refuses a retry when the connector cannot reconcile a pending send (failure path)', async () => {
    await connect()
    delete (connector as { findByClientId?: unknown }).findByClientId
    const real = openSendJournal({ dir })
    real.begin({ ...input, key: 'p1', fingerprint: createHash('sha256').update(JSON.stringify({ ...base, recipients: ['a@corp.test'], body: 'x' })).digest('hex') })
    const g = createGateway({ connectors: createConnectorRegistry([connector]), tokens, recipientContext: () => recipientContext, journal: real })
    const out = await g.tools.find((t) => t.id === 'comms.message.send')!.run({ ...base, recipients: ['a@corp.test'], body: 'x' }, live('p1'))
    expect(out).toMatchObject({ ok: false, error: { code: 'E_PARTIAL' } })
    expect(connector.sendCalls()).toBe(0)
    real.close()
  })

  it('attachments must sit under granted roots and total at most 25 MB', () => {
    const inside = path.join(dir, 'a.bin')
    writeFileSync(inside, Buffer.alloc(10))
    expect(resolveAttachments([inside], [dir])).toEqual([{ name: 'a.bin', size: 10, path: realpathSync(inside) }])
    expect(() => resolveAttachments([inside], [path.join(dir, 'other')])).toThrow(/outside/)
    expect(() => resolveAttachments([inside], [])).toThrow(/no folder/)
    const big = path.join(dir, 'big.bin')
    writeFileSync(big, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1))
    expect(() => resolveAttachments([big], [dir])).toThrow(/25 MB/)
    const half = path.join(dir, 'half.bin')
    writeFileSync(half, Buffer.alloc(14 * 1024 * 1024))
    expect(() => resolveAttachments([half, half], [dir])).toThrow(/25 MB/)
  })
})
