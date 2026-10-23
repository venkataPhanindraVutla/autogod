import { testGrant } from '@omnis/shared/testing/grant'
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
  it('crash after SMTP accept and before APPEND resumes to a resend refusal with no second send, and a grant with the resend trigger sends once more', async () => {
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
      const send = (g: ReturnType<typeof mk>, triggers: ('resend')[] = []) =>
        g.tools.find((t) => t.id === 'comms.message.send')!.run(
          { connector: 'imap_smtp', account: 'work', recipients: ['a@corp.test'], body: 'x' },
          { dryRun: false, idempotencyKey: 'imap-1', grant: testGrant({ triggers }), signal: undefined },
        )
      expect((await send(mk(crashing))).ok).toBe(false)
      expect(fake.sentCount()).toBe(1)
      const resumed = await send(mk(real))
      expect(resumed).toMatchObject({ ok: false, error: { code: 'E_DENIED', required_tier: 2, required_triggers: ['resend'] } })
      expect(resumed.error?.explanation).toMatch(/may already have been sent/)
      expect(fake.sentCount()).toBe(1)
      const confirmed = await send(mk(real), ['resend'])
      expect(confirmed.ok).toBe(true)
      expect(fake.sentCount()).toBe(2)
      real.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
