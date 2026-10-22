import { createHelperInputSource, createInputLock } from './input-lock/index.js'
import { createAxTools } from './ax/index.js'
import { createVisionTools } from './vision/index.js'
import { runStdioToolServer } from '@omnis/shared'
import { helperBinary } from '@omnis/shared/platform'
import { createHelperProcess, inputLockOptionsFromEnv, toToolDefinition } from './server-support.js'

const helper = createHelperProcess(helperBinary())
const lockOptions = inputLockOptionsFromEnv(process.env)
if (!lockOptions) {
  // The watchdog releases a lock file at a path only the launcher knows. A made-up path would be one it never releases.
  process.stderr.write('OMNIS_INPUT_LOCK_PATH is not set; start this server through the launcher\n')
  process.exit(2)
}

const lock = createInputLock({ ...lockOptions, source: createHelperInputSource(helper) })

runStdioToolServer({
  serverName: 'omnis-gui-automation',
  tools: [...createAxTools({ helper }), ...createVisionTools({ helper, lock })].map(toToolDefinition),
})
