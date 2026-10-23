import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { TokenManager, createConnectorRegistry, createGateway, createMemorySecureStore, createProviderRegistry, openSendJournal, type SendJournal } from '@omnis/comms-gateway'
import { storeImapPassword } from './register.js'
import { gmailProvider, graphMailProvider, imapProvider } from './providers.js'
import { createGmailConnector } from './gmail.js'
import { createGraphMailConnector } from './graph.js'
import { createImapSmtpConnector } from './imap.js'
import { createFakeGmail } from './testing/fake-gmail.js'
import { createFakeGraph } from './testing/fake-graph.js'
import { FAKE_IMAP_CONFIG, createFakeImap } from './testing/fake-imap.js'
import { runConnectorContract } from './testing/connector-contract.js'

runConnectorContract('gmail', () => {
  const fake = createFakeGmail()
  return {
    connector: createGmailConnector({ fetch: fake.fetch }),
    providers: [gmailProvider('client-id')],
    account: 'work',
    accessToken: 'fake-access-1',
    seed: fake.seed,
    sentCount: fake.sentCount,
    draftCount: fake.draftCount,
    labelsOf: fake.labelsOf,
  }
})

runConnectorContract('graph-mail', () => {
  const fake = createFakeGraph()
  return {
    connector: createGraphMailConnector({ fetch: fake.fetch }),
    providers: [graphMailProvider('client-id')],
    account: 'work',
    accessToken: 'fake-access-1',
    seed: fake.seed,
    sentCount: fake.sentCount,
    draftCount: fake.draftCount,
    labelsOf: fake.labelsOf,
  }
})

runConnectorContract('imap-smtp', () => {
  const fake = createFakeImap('fake-password-123')
  return {
    connector: createImapSmtpConnector({ configFor: () => FAKE_IMAP_CONFIG, openImap: fake.openImap, openSmtp: fake.openSmtp }),
    providers: [imapProvider()],
    account: 'work',
    accessToken: 'fake-password-123',
    seed: fake.seed,
    sentCount: fake.sentCount,
    draftCount: fake.draftCount,
    labelsOf: fake.labelsOf,
  }
})

describe('imap-smtp exactly-once (lookup is not authoritative)', () => {
  it('crash after SMTP accept and before APPEND resumes to E_PARTIAL with no second send, and resend_confirmed sends once more', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-imap-'))
    try {
      const fake = createFakeImap('fake-password-123')
      fake.failAppendToSent = true
      const real = openSendJournal({ dir })
      const crashing: SendJournal = { begin: (i) => real.begin(i), complete: () => { throw new Error('crash') }, close: () => real.close() }
      const providers = createProviderRegistry([imapProvider()])
      const tokens = new TokenManager({ store: createMemorySecureStore(), providers })
      await storeImapPassword(tokens, 'work', 'fake-password-123')
      const mk = (journal: SendJournal) =>
        createGateway({
          connectors: createConnectorRegistry([createImapSmtpConnector({ configFor: () => FAKE_IMAP_CONFIG, openImap: fake.openImap, openSmtp: fake.openSmtp })]),
          tokens,
          recipientContext: () => ({ orgDomains: ['corp.test'], knownRecipients: [] }),
          journal,
        })
      const send = (g: ReturnType<typeof mk>, extra: object = {}) =>
        g.tools.find((t) => t.id === 'comms.message.send')!.run(
          { connector: 'imap_smtp', account: 'work', recipients: ['a@corp.test'], body: 'x', ...extra },
          { dryRun: false, idempotencyKey: 'imap-1', signal: undefined, grant: { tier: 3 as const, triggers: ['external_recipient' as const], method: 'click' as const, roots: [], org_domains: [], task_id: 'task-test', node_id: 'node-test' } },
        )
      expect((await send(mk(crashing))).ok).toBe(false)
      expect(fake.sentCount()).toBe(1)
      const resumed = await send(mk(real))
      expect(resumed).toMatchObject({ ok: false, error: { code: 'E_PARTIAL' } })
      expect(resumed.error?.explanation).toMatch(/confirm before resending/)
      expect(fake.sentCount()).toBe(1)
      const confirmed = await send(mk(real), { resend_confirmed: true })
      expect(confirmed.ok).toBe(true)
      expect(fake.sentCount()).toBe(2)
      real.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
