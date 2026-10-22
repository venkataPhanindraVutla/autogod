/**
 * Public entry. The schemas live in contract.ts; this file is the surface
 * every other package imports, so the export list stays in one place.
 */
export {
  TIERS,
  TierSchema,
  RUNGS,
  RungSchema,
  ERROR_CODES,
  ErrorCodeSchema,
  ToolErrorSchema,
  ToolResultSchema,
  ESCALATION_TRIGGERS,
  EscalationTriggerSchema,
  TierEscalationSchema,
  TierEscalationWhenSchema,
  GRANT_METHODS,
  GrantMethodSchema,
  GrantSchema,
  RESERVED_ARG_KEYS,
  CapabilitySchema,
  defineCapability,
} from './contract.js'
export type {
  Tier,
  Rung,
  ErrorCode,
  ToolError,
  ToolResult,
  EscalationTrigger,
  TierEscalation,
  TierEscalationWhen,
  Grant,
  GrantMethod,
  ReservedArgKey,
  Capability,
  DefinedCapability,
} from './contract.js'
