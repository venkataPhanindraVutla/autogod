import path from 'node:path'
import { grantedRootsFromEnv, runStdioToolServer } from '../../../../shared/src/index.js'
import { createPlaywrightDriver } from './playwright-driver.js'
import { createBrowserTools } from './tools.js'

/**
 * The agent's own Chromium profile lives under the first granted root. With no
 * granted root the profile is outside every root and each call is E_DENIED;
 * the user's browser profile is never used. The executable is required
 * because this package never downloads a browser.
 */
const roots = grantedRootsFromEnv()
const base = roots[0] ?? path.join(process.env.OMNIS_RUNTIME_DIR ?? '/nonexistent', 'browser')
const executablePath = process.env.OMNIS_CHROMIUM_PATH ?? ''

const browser = createBrowserTools({
  driver: createPlaywrightDriver({ executablePath }),
  roots,
  profileDir: path.join(base, 'agent-profile'),
  downloadDir: path.join(base, 'downloads'),
})

runStdioToolServer({ serverName: 'omnis-browser-agent', tools: browser.tools })
