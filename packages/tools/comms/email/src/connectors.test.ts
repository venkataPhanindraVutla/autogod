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
