/**
 * This folder is not a workspace importer yet, so package names do not
 * resolve under a frozen lockfile. The contract package already pins zod.
 */
export { z } from '../../../../capability-spec/node_modules/zod/index.js'
export {
  ESCALATION_TRIGGERS,
  ToolResultSchema,
  defineCapability,
} from '../../../../capability-spec/src/index.js'
export type { ErrorCode, Tier, ToolResult } from '../../../../capability-spec/src/index.js'
export { createId, createLogger, defineTool, grantRootedArgs, redact, withGrantRoots } from '../../../../shared/src/index.js'
export type { Logger, ToolContext, ToolDefinition, ToolResultBody } from '../../../../shared/src/index.js'
