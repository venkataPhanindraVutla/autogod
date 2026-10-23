/**
 * This folder is not a workspace importer yet, so package names do not
 * resolve under a frozen lockfile. The contract package already pins zod.
 * The shell binding is the T-120 public entry (executor.ts), not a copy.
 */
export { z } from '../../../../capability-spec/node_modules/zod/index.js'
export { CapabilitySchema, ToolResultSchema, defineCapability } from '../../../../capability-spec/src/index.js'
export type { ErrorCode, ToolResult } from '../../../../capability-spec/src/index.js'
export { createId, createLogger, defineTool, grantRootedArgs, redact, withGrantRoots } from '../../../../shared/src/index.js'
export type { Logger, ToolContext, ToolDefinition, ToolResultBody } from '../../../../shared/src/index.js'
export { USER_CACHE_FOLDERS, executeShell, toolGrant, toolSandbox } from '../../shell/src/index.js'
export type { ShellArgs, ShellCall } from '../../shell/src/index.js'
