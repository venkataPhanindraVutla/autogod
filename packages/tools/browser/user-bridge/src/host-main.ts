import { readFileSync } from 'node:fs'
import { ipcAddress } from '../../../../shared/src/platform/index.js'
import { NativeHostLink } from './link.js'
import { serveRelay } from './relay.js'

/**
 * The process Chrome or Edge starts for com.omnis.bridge. stdio is the
 * native-messaging pipe, so stdout carries frames only. The secret comes
 * from OMNIS_BRIDGE_SECRET when a launcher set it; the Windows `.cmd` launcher instead names the
 * install's config file in OMNIS_BRIDGE_CONFIG (a path, never the secret), because the browser
 * starts the host with the browser's environment, not the daemon's.
 */
function readSecret(): string {
  const direct = process.env.OMNIS_BRIDGE_SECRET ?? ''
  if (direct !== '') return direct
  const config = process.env.OMNIS_BRIDGE_CONFIG ?? ''
  if (config === '') return ''
  try {
    const parsed = JSON.parse(readFileSync(config, 'utf8')) as { secret?: unknown }
    return typeof parsed.secret === 'string' ? parsed.secret : ''
  } catch {
    return ''
  }
}

const secret = readSecret()
if (secret.length < 32) process.exit(1)

const link = new NativeHostLink({ input: process.stdin, output: process.stdout, secret })
const socketPath = process.env.OMNIS_BRIDGE_SOCKET ?? ipcAddress('bridge')
void serveRelay({ socketPath, link, token: secret }).then((server) => {
  process.stdin.once('close', () => server.close())
})
