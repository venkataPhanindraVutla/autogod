/** Closed set from the capability contract. The kit does not invent codes. */
export const TOOL_ERROR_CODES = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number]

export interface ToolErrorBody {
  code: ToolErrorCode
  explanation: string
}

/**
 * Mirrors the capability-spec ToolResult fields. Shared cannot import that
 * package (ADR-0002), so the kit checks the same invariants locally.
 */
export interface ToolResultBody {
  ok: boolean
  dry_run: boolean
  before: unknown
  after: unknown
  undo_handle: string | null
  undo_unavailable_reason?: string
  error?: ToolErrorBody
}

export interface ToolContext {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

export interface ArgsSchema {
  parse(input: unknown): unknown
  toJSONSchema(): Record<string, unknown>
}

export interface ToolDefinition {
  id: string
  description: string
  tier: 0 | 1 | 2 | 3
  rungs: readonly string[]
  dry_run: boolean
  idempotency_key: string
  tier_escalation: readonly { trigger: string; raise_to: number }[]
  args: ArgsSchema
  run(args: unknown, ctx: ToolContext): Promise<ToolResultBody>
}
