import { createEmailConnectors } from '../../email/src/register.js'
import { gmailProvider, graphMailProvider, imapProvider } from '../../email/src/providers.js'
import { createSlackConnector, slackProvider } from '../../chat/src/slack.js'
import { createTeamsConnector, teamsProvider } from '../../chat/src/teams.js'
import path from 'node:path'
import { runStdioToolServer } from '../../../../shared/src/index.js'
import { createGateway } from './capabilities.js'
import { createConnectorRegistry } from './connector.js'
import { createProviderRegistry } from './providers.js'
import { createSecureStoreFromEnv } from './keychain-store.js'
import { openSendJournal } from './send-journal.js'
import { TokenManager } from './tokens.js'

const orgDomains = (process.env.OMNIS_ORG_DOMAINS ?? '')
  .split(',')
  .map((domain) => domain.trim().toLowerCase())
  .filter((domain) => domain.length > 0)

// T-211: email providers are data; client ids come from app configuration.
const providers = createProviderRegistry([
  imapProvider(),
  ...(process.env.OMNIS_GMAIL_CLIENT_ID ? [gmailProvider(process.env.OMNIS_GMAIL_CLIENT_ID)] : []),
  ...(process.env.OMNIS_GRAPH_CLIENT_ID ? [graphMailProvider(process.env.OMNIS_GRAPH_CLIENT_ID)] : []),
  // T-212: Slack and Teams.
  ...(process.env.OMNIS_SLACK_CLIENT_ID ? [slackProvider({ client_id: process.env.OMNIS_SLACK_CLIENT_ID })] : []),
  ...(process.env.OMNIS_TEAMS_CLIENT_ID ? [teamsProvider({ client_id: process.env.OMNIS_TEAMS_CLIENT_ID })] : []),
])

const gateway = createGateway({
  // gmail, graph_mail, imap_smtp (T-211). IMAP account settings are supplied by the app layer.
  connectors: createConnectorRegistry([...createEmailConnectors(), createSlackConnector(), createTeamsConnector()]),
  // Keychain through the helper when OMNIS_NATIVE_HELPER (alias OMNIS_MACOS_HELPER) is set, otherwise E_UNSUPPORTED (T-108).
  tokens: new TokenManager({ store: createSecureStoreFromEnv(process.env), providers }),
  recipientContext: () => ({ orgDomains, knownRecipients: [] }),
  // Durable idempotency (B10): the per-user runtime directory comes from the app layer.
  ...(process.env.OMNIS_RUNTIME_DIR ? { journal: openSendJournal({ dir: path.join(process.env.OMNIS_RUNTIME_DIR, 'comms') }) } : {}),
  attachmentRoots: () => (process.env.OMNIS_ATTACHMENT_ROOTS ?? '').split(path.delimiter).filter((root) => root.length > 0),
})

runStdioToolServer({ serverName: 'omnis-comms-gateway', tools: gateway.tools })
