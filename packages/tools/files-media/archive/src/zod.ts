/**
 * This folder is not a workspace package yet, so it cannot depend on zod
 * directly. The copy already installed for the capability contract is the
 * same library. The integrator switches this to `import { z } from 'zod'`
 * when the package is added to the lockfile.
 */
export { z } from '../../../../capability-spec/node_modules/zod/index.js'
