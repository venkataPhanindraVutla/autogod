/**
 * This folder is not a workspace importer yet, so package names do not
 * resolve under a frozen lockfile. The contract package already pins zod.
 * HTTP does not import the test package or the shell executor: ARCHITECTURE
 * §7.7 forbids a curl shell-out.
 */
export { z } from '../../../../capability-spec/node_modules/zod/index.js'
export { ToolResultSchema, defineCapability } from '../../../../capability-spec/src/index.js'
export type { ToolResult } from '../../../../capability-spec/src/index.js'
export { createId, createLogger, defineTool, redact } from '../../../../shared/src/index.js'
export type { Logger, ToolContext, ToolDefinition, ToolResultBody } from '../../../../shared/src/index.js'
