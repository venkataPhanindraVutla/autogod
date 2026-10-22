import path from 'node:path'
import { runStdioToolServer } from '@omnis/shared'
import { runtimeDir as platformRuntimeDir } from '@omnis/shared/platform'
import { createMeetings } from './capabilities.js'
import { createSqliteIdempotencyStore } from './idempotency.js'
import { openerFor } from './opener.js'
import { PortUnavailableError } from './ports.js'

/**
 * Standalone entry. A tool server cannot import gui-automation or native-os,
 * so every GUI port here answers E_UNSUPPORTED until the harness composes
 * real ones (README, "Wiring the ports"). Dry runs of join still work.
 */
const unavailable = (name: string) => async (): Promise<never> => {
  throw new PortUnavailableError(name)
}

const runtimeDir = platformRuntimeDir()

const meetings = createMeetings({
  ax: { snapshot: unavailable('accessibility'), press: unavailable('accessibility'), setValue: unavailable('accessibility') },
  hotkeys: { send: unavailable('hotkey') },
  opener: openerFor(),
  inputLock: { acquire: unavailable('input lock') },
  browser: { ownsMeetTab: async () => false },
  store: createSqliteIdempotencyStore(path.join(runtimeDir, 'meetings.sqlite')),
})

runStdioToolServer({ serverName: 'omnis-comms-meetings', tools: meetings.tools })
