import { runStdioToolServer } from '../../../../shared/src/index.js'
import { ipcAddress } from '../../../../shared/src/platform/index.js'
import { SocketLink } from './relay.js'
import { createUserBridgeTools } from './tools.js'

/**
 * MCP entry for the browser-bridge server. It starts and lists its tools
 * whether or not the browser is connected; each call then answers
 * E_UNSUPPORTED with the install steps when the host socket is missing.
 */
const socketPath = process.env.OMNIS_BRIDGE_SOCKET ?? ipcAddress('bridge')

const bridge = createUserBridgeTools({ link: new SocketLink(socketPath) })

runStdioToolServer({ serverName: 'omnis-browser-bridge', tools: bridge.tools })
