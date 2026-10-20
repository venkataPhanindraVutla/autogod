import { CapabilitySchema, ToolResultSchema, type ErrorCode, type ToolResult } from '@omnis/capability-spec'
import {
  defineTool,
  type DefineToolInput,
  type Logger,
  type ToolDefinition,
  type ToolResultBody,
} from '@omnis/shared'
import type { StubFs } from './fs-io.js'

export interface StubDeps {
  logger?: Logger
  fs?: StubFs
}

/** Metadata is checked by the contract package, then by the kit. */
export function defineStubTool(spec: DefineToolInput): ToolDefinition {
  CapabilitySchema.parse({
    id: spec.id,
    tier: spec.tier,
    rungs: [...spec.rungs],
    dry_run: spec.dry_run,
    idempotency_key: spec.idempotency_key,
    tier_escalation: [...(spec.tier_escalation ?? [])],
  })
  return defineTool(spec)
}

export function toolResult(result: ToolResult): ToolResultBody {
  return ToolResultSchema.parse(result)
}

export function toolFailure(
  dryRun: boolean,
  code: ErrorCode,
  explanation: string,
  undoReason: string,
): ToolResultBody {
  return toolResult({
    ok: false,
    dry_run: dryRun,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: undoReason,
    error: { code, explanation },
  })
}

/** Logs the outcome only. Paths, arguments, and file bodies stay out of the line. */
export function logOutcome(logger: Logger, id: string, ok: boolean, code?: ErrorCode): void {
  logger.info(id, code === undefined ? { ok } : { ok, code })
}
