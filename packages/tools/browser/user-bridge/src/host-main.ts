import { ipcAddress } from '../../../../shared/src/platform/index.js'
import { NativeHostLink } from './link.js'
import { serveRelay } from './relay.js'

/**
 * The process Chrome or Edge starts for com.omnis.bridge. stdio is the
 * native-messaging pipe, so stdout carries frames only. The secret comes
 * from the environment the launcher resolved from {{cred:omnis-bridge}}.
 */
const secret = process.env.OMNIS_BRIDGE_SECRET ?? ''
const runtime = process.env.OMNIS_RUNTIME_DIR ?? ''
if (secret.length < 32 || runtime.length === 0) process.exit(1)

const link = new NativeHostLink({ input: process.stdin, output: process.stdout, secret })
const socketPath = process.env.OMNIS_BRIDGE_SOCKET ?? ipcAddress('bridge')
void serveRelay({ socketPath, link, token: secret }).then((server) => {
  process.stdin.once('close', () => server.close())
})
