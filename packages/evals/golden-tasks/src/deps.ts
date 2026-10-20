/**
 * File paths, not package specifiers. This workspace member has no lockfile
 * importer; declaring `zod` or `@omnis/capability-spec` makes
 * `pnpm install --frozen-lockfile` fail until an integrator adds one.
 * The contract package is the only schema source.
 */
export { z } from '../../../capability-spec/node_modules/zod/index.js'

export {
  CapabilitySchema,
  ErrorCodeSchema,
  RungSchema,
  TierSchema,
  ToolErrorSchema,
} from '../../../capability-spec/src/index.js'

export type { Capability, ErrorCode, Rung, Tier, ToolError } from '../../../capability-spec/src/index.js'
