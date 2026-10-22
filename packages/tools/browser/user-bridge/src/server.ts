import { runStdioToolServer } from '../../../../shared/src/index.js'
import { ipcAddress } from '../../../../shared/src/platform/index.js'
import { BridgeUnavailable, type BridgeLink, type ExtensionReply } from './link.js'
import { SocketLink } from './relay.js'
import { createUserBridgeTools } from './tools.js'

class UnconfiguredLink implements BridgeLink {
  request(): Promise<ExtensionReply> {
    return Promise.reject(new BridgeUnavailable())
  }
}

/**
 * MCP entry for the browser-bridge server. It starts and lists its tools
 * whether or not the browser is connected; each call then answers
 * E_UNSUPPORTED with the install steps when the host socket is missing.
 */
const socketPath = process.env.OMNIS_BRIDGE_SOCKET ?? ipcAddress('bridge')

// The bridge secret reaches this process as OMNIS_BRIDGE_SECRET, resolved from the omnis-bridge
// credential by the harness (never from a manifest value). Without it the tools still list, and
// every call answers E_UNSUPPORTED with the install steps, as when the host is not running.
const token = process.env.OMNIS_BRIDGE_SECRET ?? ''

const bridge = createUserBridgeTools({
  link: token.length >= 32 ? new SocketLink(socketPath, token) : new UnconfiguredLink(),
})

runStdioToolServer({ serverName: 'omnis-browser-bridge', tools: bridge.tools })
