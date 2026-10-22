import path from 'node:path'
import { grantedRootsFromEnv, runStdioToolServer } from '../../../../shared/src/index.js'
import { resolveChromiumPath } from './chromium-path.js'
import { createPlaywrightDriver } from './playwright-driver.js'
import { createBrowserTools } from './tools.js'

/**
 * The agent's own Chromium profile lives under the first granted root. With no
 * granted root the profile is outside every root and each call is E_DENIED;
 * the user's browser profile is never used. This package never downloads a browser: the executable
 * is OMNIS_CHROMIUM_PATH, or on Windows an installed Edge or Chrome. Without one every call answers
 * E_UNSUPPORTED with install guidance.
 */
const roots = grantedRootsFromEnv()
const base = roots[0] ?? path.join(process.env.OMNIS_RUNTIME_DIR ?? '/nonexistent', 'browser')
const executablePath = resolveChromiumPath()

const browser = createBrowserTools({
  driver: createPlaywrightDriver({ executablePath }),
  roots,
  profileDir: path.join(base, 'agent-profile'),
  downloadDir: path.join(base, 'downloads'),
})

runStdioToolServer({ serverName: 'omnis-browser-agent', tools: browser.tools })
