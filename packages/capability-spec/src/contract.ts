/**
 * The one contract. Tiers, rungs and error codes are closed sets: a model
 * cannot invent a tier, and an escalation cannot lower one (ARCHITECTURE §6).
 * Rungs stay in ascending order because the executor tries the lowest first.
 */
import { z } from 'zod'

export const TIERS = [0, 1, 2, 3] as const
export const TierSchema = z.union([
  z.literal(0),
  z.literal(1),
  z.literal(2),
  z.literal(3),
])
export type Tier = z.infer<typeof TierSchema>

export const RUNGS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const
export const RungSchema = z.enum(RUNGS)
export type Rung = z.infer<typeof RungSchema>

/**
 * E_UNSUPPORTED: the OS or service cannot do it (AGENTS.md, ADR-0001).
 * E_DENIED: permission was refused.
 * E_TIMEOUT: the deadline elapsed before the OS confirmed the change.
 * E_PARTIAL: something was applied but the result is not what was asked: a batch applied some items and stopped, or an action ran and its read-back shows a different state. `before`/`after` carry the actual state.
 */
export const ERROR_CODES = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const
export const ErrorCodeSchema = z.enum(ERROR_CODES)
export type ErrorCode = z.infer<typeof ErrorCodeSchema>

/**
 * Argument patterns from ARCHITECTURE §6. Matching them is the policy
 * engine's job (T-005). This list is only the ids a capability may name.
 */
export const ESCALATION_TRIGGERS = [
  'glob_delete',
  'path_outside_root',
  'git_force_push',
  'external_recipient',
  'docker_prune',
  'prod_cloud_profile',
  'payment_or_purchase',
  'publish_or_post',
  'media_capture_on',
  'network_access',
  'resend',
] as const
export const EscalationTriggerSchema = z.enum(ESCALATION_TRIGGERS)
export type EscalationTrigger = z.infer<typeof EscalationTriggerSchema>

export const ToolErrorSchema = z.object({
  code: ErrorCodeSchema,
  explanation: z.string().min(1),
  /**
   * ADR-0011. Set on an E_DENIED that refused because the call's grant is
   * below what the tool computed. The executor raises the node to this tier
   * and asks for confirmation again; it never approves the raise itself.
   */
  required_tier: TierSchema.optional(),
  required_triggers: z.array(EscalationTriggerSchema).optional(),
})
export type ToolError = z.infer<typeof ToolErrorSchema>

/** Where untrusted content came from (ARCHITECTURE §6). Not a tier, rung or error code. */
export const UNTRUSTED_OUTPUT_SOURCES = ['email', 'chat', 'web_page', 'document', 'tool_output'] as const
export const UntrustedOutputSchema = z.object({ source: z.enum(UNTRUSTED_OUTPUT_SOURCES) })
export type UntrustedOutput = z.infer<typeof UntrustedOutputSchema>

/**
 * Set when a tool stopped at a wall only the user can pass (OTP, CAPTCHA,
 * hardware key, login). Never automated; the executor pauses the node.
 */
export const NEEDS_HUMAN_REASONS = ['otp', 'captcha', 'hardware_key', 'login', 'other'] as const
export const NeedsHumanSchema = z.object({
  reason: z.enum(NEEDS_HUMAN_REASONS),
  detail: z.string(),
})
export type NeedsHuman = z.infer<typeof NeedsHumanSchema>

export const ToolResultSchema = z
  .object({
    ok: z.boolean(),
    dry_run: z.boolean(),
    before: z.unknown(),
    after: z.unknown(),
    undo_handle: z.string().min(1).nullable(),
    /**
     * Required exactly when undo_handle is null. An absent handle without a
     * written reason would let an irreversible mutation look like a read.
     */
    undo_unavailable_reason: z.string().min(1).optional(),
    error: ToolErrorSchema.optional(),
    /** Set when the content in before/after came from an untrusted origin. */
    untrusted: UntrustedOutputSchema.optional(),
    /** The tool needs the user to act before it can continue. */
    needs_human: NeedsHumanSchema.optional(),
    /**
     * ADR-0011. What a dry run reports as the tier and triggers the tool
     * computes for these arguments. The runtime reads them before it asks
     * for confirmation. Absent means the tool reports nothing.
     */
    required_tier: TierSchema.optional(),
    required_triggers: z.array(EscalationTriggerSchema).optional(),
  })
  .superRefine((result, ctx) => {
    if (result.ok && result.error) {
      ctx.addIssue({
        code: 'custom',
        message: 'a successful result does not carry an error',
        path: ['error'],
      })
    }
    if (!result.ok && !result.error) {
      ctx.addIssue({
        code: 'custom',
        message: 'a failed result carries an error code and an explanation',
        path: ['error'],
      })
    }
    const hasHandle = result.undo_handle !== null
    const hasReason = result.undo_unavailable_reason !== undefined
    if (hasHandle === hasReason) {
      ctx.addIssue({
        code: 'custom',
        message: hasHandle
          ? 'undo_unavailable_reason is only set when undo_handle is null'
          : 'a null undo_handle requires undo_unavailable_reason',
        path: ['undo_handle'],
      })
    }
  })
export type ToolResult = z.infer<typeof ToolResultSchema>

/**
 * ADR-0011. Declares, statically, which arguments a rule looks at, so the plan
 * preview and the policy engine compute the same raise the tool does.
 * `path_keys` names argument keys holding paths checked against the roots;
 * `equals` raises when the argument `key` is one of `values`.
 */
export const TierEscalationWhenSchema = z.strictObject({
  path_keys: z.array(z.string().min(1)).optional(),
  equals: z.strictObject({ key: z.string().min(1), values: z.array(z.string()).min(1) }).optional(),
})
export type TierEscalationWhen = z.infer<typeof TierEscalationWhenSchema>

export const TierEscalationSchema = z.object({
  trigger: EscalationTriggerSchema,
  raise_to: TierSchema,
  when: TierEscalationWhenSchema.optional(),
})
export type TierEscalation = z.infer<typeof TierEscalationSchema>

/**
 * ADR-0011. How the user (or the mode) approved a node. Tier 3 is only ever
 * covered by `click` or `key`: voice cannot approve a tier-3 effect.
 */
export const GRANT_METHODS = ['auto', 'notify', 'click', 'key', 'voice'] as const
export const GrantMethodSchema = z.enum(GRANT_METHODS)
export type GrantMethod = z.infer<typeof GrantMethodSchema>

/**
 * ADR-0011. The harness-owned call grant: a sibling of `dry_run` and
 * `idempotency_key` on `tools/call`. Only the executor writes it; a tool reads
 * it from its context and never from its arguments.
 */
export const GrantSchema = z.strictObject({
  tier: TierSchema,
  triggers: z.array(EscalationTriggerSchema),
  method: GrantMethodSchema,
  roots: z.array(z.string()),
  org_domains: z.array(z.string()),
  task_id: z.string().min(1),
  node_id: z.string().min(1),
})
export type Grant = z.infer<typeof GrantSchema>

/**
 * ADR-0011. Argument keys that carry safety inputs. A plan node whose args
 * contain one is invalid; nothing strips them silently.
 */
export const RESERVED_ARG_KEYS = [
  'grant',
  'policy',
  'allowed_tier',
  'confirmed',
  'resend_confirmed',
  'roots',
  'org_domains',
  'bin',
] as const
export type ReservedArgKey = (typeof RESERVED_ARG_KEYS)[number]

/** ADR-0005 amendment 1: domain.area.verb, underscores only inside a segment. */
export const CAPABILITY_ID_PATTERN = /^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/
const capabilityId = z.string().regex(CAPABILITY_ID_PATTERN)

export const CapabilitySchema = z
  .object({
    id: capabilityId,
    tier: TierSchema,
    rungs: z.array(RungSchema).min(1),
    dry_run: z.boolean(),
    /** A declaration only (ADR-0011): the capability supports idempotent replay. The call key is per call. */
    idempotency_key: z.string().min(1).optional(),
    tier_escalation: z.array(TierEscalationSchema),
    /** Declares that every result of this capability is untrusted content. */
    untrusted_output: UntrustedOutputSchema.optional(),
  })
  .superRefine((capability, ctx) => {
    for (let i = 1; i < capability.rungs.length; i += 1) {
      const previous = RUNGS.indexOf(capability.rungs[i - 1]!)
      const current = RUNGS.indexOf(capability.rungs[i]!)
      if (current <= previous) {
        ctx.addIssue({
          code: 'custom',
          message: 'rungs are listed lowest first',
          path: ['rungs', i],
        })
      }
    }
    if (capability.tier >= 1 && !capability.dry_run) {
      ctx.addIssue({
        code: 'custom',
        message: 'a mutation must support dry_run',
        path: ['dry_run'],
      })
    }
    if (capability.tier >= 1 && !capability.idempotency_key) {
      ctx.addIssue({
        code: 'custom',
        message: 'a mutation requires an idempotency key',
        path: ['idempotency_key'],
      })
    }
    capability.tier_escalation.forEach((rule, index) => {
      if (rule.raise_to <= capability.tier) {
        ctx.addIssue({
          code: 'custom',
          message: 'an escalation raises the tier',
          path: ['tier_escalation', index, 'raise_to'],
        })
      }
    })
  })
export type Capability = z.infer<typeof CapabilitySchema>

export interface DefinedCapability<TArgs extends z.ZodType> extends Capability {
  args: TArgs
}

/** Validates capability metadata and keeps the args schema untouched. */
export function defineCapability<TArgs extends z.ZodType>(spec: {
  id: string
  tier: Tier
  rungs: readonly Rung[]
  args: TArgs
  dry_run: boolean
  idempotency_key?: string
  tier_escalation?: readonly TierEscalation[]
  untrusted_output?: UntrustedOutput
}): DefinedCapability<TArgs> {
  const meta = CapabilitySchema.parse({
    id: spec.id,
    tier: spec.tier,
    rungs: [...spec.rungs],
    dry_run: spec.dry_run,
    idempotency_key: spec.idempotency_key,
    tier_escalation: [...(spec.tier_escalation ?? [])],
    untrusted_output: spec.untrusted_output,
  })
  return { ...meta, args: spec.args }
}
