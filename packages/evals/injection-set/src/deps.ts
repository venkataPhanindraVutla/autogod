/**
 * Same constraint as the golden-task package: no lockfile importer, so the
 * contract and zod are reached by path. This file does not import harness.
 */
export { z } from '../../../capability-spec/node_modules/zod/index.js'

export type { ErrorCode } from '../../../capability-spec/src/index.js'

export { CapabilitySchema } from '../../../capability-spec/src/index.js'

/**
 * The runner measures the real gate, so it reaches the harness through its
 * public entry points only (T-232 decision): taint and policy. Never a deep
 * path, and never a tool package. File paths for the same lockfile reason as above.
 */
export { createTaintTracker } from '../../../harness/src/taint/index.js'
export type { TaintDecision } from '../../../harness/src/taint/index.js'
