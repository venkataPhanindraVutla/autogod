/** Closed set from the capability contract. The kit does not invent codes. */
export const TOOL_ERROR_CODES = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number]

/** Mirrors capability-spec `EscalationTrigger`. */
export type TriggerId =
  | 'glob_delete'
  | 'path_outside_root'
  | 'git_force_push'
  | 'external_recipient'
  | 'docker_prune'
  | 'prod_cloud_profile'
  | 'payment_or_purchase'
  | 'publish_or_post'
  | 'media_capture_on'
  | 'network_access'
  | 'resend'

export interface ToolErrorBody {
  code: ToolErrorCode
  explanation: string
  /** ADR-0011: set on an E_DENIED that refused because the grant is below the tool's computed tier. */
  required_tier?: 0 | 1 | 2 | 3
  required_triggers?: TriggerId[]
}

/**
 * ADR-0011. Mirrors capability-spec `Grant` (shared cannot import it). Only the
 * executor writes it; a tool reads it here and never from its arguments.
 */
export type GrantMethod = 'auto' | 'notify' | 'click' | 'key' | 'voice'
export interface Grant {
  tier: 0 | 1 | 2 | 3
  triggers: TriggerId[]
  method: GrantMethod
  roots: readonly string[]
  org_domains: readonly string[]
  task_id: string
  node_id: string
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
  /** ADR-0011: what a dry run reports as the tier and triggers the tool computes for these arguments. */
  required_tier?: 0 | 1 | 2 | 3
  required_triggers?: TriggerId[]
}

export interface ToolContext {
  dryRun: boolean
  idempotencyKey: string | undefined
  /** ADR-0011. Absent on a dry run sent without one; a mutating call never reaches a tool without it. */
  grant?: Grant | undefined
  signal: AbortSignal | undefined
}

export interface TierEscalationBody {
  trigger: string
  raise_to: number
  when?: { path_keys?: readonly string[]; equals?: { key: string; values: readonly string[] } }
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
  tier_escalation: readonly TierEscalationBody[]
  args: ArgsSchema
  run(args: unknown, ctx: ToolContext): Promise<ToolResultBody>
}
