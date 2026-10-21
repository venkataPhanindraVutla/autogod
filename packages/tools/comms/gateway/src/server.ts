import { runStdioToolServer } from '../../../../shared/src/index.js'
import { createGateway } from './capabilities.js'
import { GatewayError } from './errors.js'
import { createConnectorRegistry } from './connector.js'
import { createProviderRegistry } from './providers.js'
import type { SecureStore } from './secure-store.js'
import { TokenManager } from './tokens.js'

/**
 * No Keychain adapter exists in the tool layer yet (the app layer owns it), so
 * token reads fail closed. Connectors (T-211 to T-213) register on the
 * registry below, and the Keychain adapter replaces this store with them.
 */
const unavailableStore: SecureStore = {
  async get() {
    throw new GatewayError('E_UNSUPPORTED', 'no secure token store is configured')
  },
  async set() {
    throw new GatewayError('E_UNSUPPORTED', 'no secure token store is configured')
  },
  async delete() {
    throw new GatewayError('E_UNSUPPORTED', 'no secure token store is configured')
  },
}

const orgDomains = (process.env.OMNIS_ORG_DOMAINS ?? '')
  .split(',')
  .map((domain) => domain.trim().toLowerCase())
  .filter((domain) => domain.length > 0)

const gateway = createGateway({
  connectors: createConnectorRegistry(),
  tokens: new TokenManager({ store: unavailableStore, providers: createProviderRegistry() }),
  recipientContext: () => ({ orgDomains, knownRecipients: [] }),
})

runStdioToolServer({ serverName: 'omnis-comms-gateway', tools: gateway.tools })
