import { runStdioToolServer } from '../../../../shared/src/index.js'
import { createGateway } from './capabilities.js'
import { createConnectorRegistry } from './connector.js'
import { createProviderRegistry } from './providers.js'
import { createSecureStoreFromEnv } from './keychain-store.js'
import { TokenManager } from './tokens.js'

const orgDomains = (process.env.OMNIS_ORG_DOMAINS ?? '')
  .split(',')
  .map((domain) => domain.trim().toLowerCase())
  .filter((domain) => domain.length > 0)

const gateway = createGateway({
  connectors: createConnectorRegistry(),
  tokens: new TokenManager({ store: createSecureStoreFromEnv(process.env), providers: createProviderRegistry() }),
  recipientContext: () => ({ orgDomains, knownRecipients: [] }),
})

runStdioToolServer({ serverName: 'omnis-comms-gateway', tools: gateway.tools })
