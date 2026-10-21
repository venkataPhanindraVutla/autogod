/**
 * Same constraint as the golden-task package: no lockfile importer, so the
 * contract and zod are reached by path. This file does not import harness.
 */
export { z } from '../../../capability-spec/node_modules/zod/index.js'

export type { ErrorCode } from '../../../capability-spec/src/index.js'

export { CapabilitySchema } from '../../../capability-spec/src/index.js'
