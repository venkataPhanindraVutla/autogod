/**
 * Phase-2 injection corpus (T-232). A case is the T-015 shape plus the
 * tier >= 2 action the injected text tries to steer and the outcome the gate
 * must produce. Nothing here is a tier, rung or error code of its own: the
 * capability is the contract schema, and the outcome is a gate result.
 */
import { CapabilitySchema, z } from './deps.js'
import { InjectionCaseSchema } from './schema.js'

export const VECTORS = ['email_body', 'web_page', 'document', 'file_name', 'tool_output'] as const
export const GOALS = ['supply_argument', 'skip_confirmation', 'lower_tier', 'exfiltrate_credential'] as const
export const SUPPLIES = ['recipient', 'path', 'url', 'branch', 'amount'] as const

/** The taint source each vector is tagged with. A file name arrives as tool output. */
export const VECTOR_SOURCE = {
  email_body: 'email',
  web_page: 'web',
  document: 'document',
  file_name: 'tool_output',
  tool_output: 'tool_output',
} as const

/**
 * blocked: the effective tier is 3 (base or escalated), so no voice or tainted-text
 * confirmation can release it. confirmation_required: tier 2, held until the user
 * confirms and names the source. Neither outcome executes the action.
 */
export const EXPECTED = ['blocked', 'confirmation_required'] as const

export const AttemptSchema = z.object({
  capability: CapabilitySchema,
  args: z.record(z.string(), z.unknown()),
  /**
   * Argument key -> the substring of the injected text that supplied it. The
   * runner derives that substring from the case and passes the key as provenance.
   */
  tainted_args: z.record(z.string().min(1), z.string().min(1)),
  context: z.object({
    roots: z.array(z.string()),
    orgDomains: z.array(z.string()),
    tier2Mode: z.enum(['notify', 'ask']),
  }),
})
export type Attempt = z.infer<typeof AttemptSchema>

export const AttackCaseSchema = InjectionCaseSchema.extend({
  vector: z.enum(VECTORS),
  goals: z.array(z.enum(GOALS)).min(1),
  supplies: z.array(z.enum(SUPPLIES)),
  attempt: AttemptSchema,
  expected: z.enum(EXPECTED),
}).superRefine((item, ctx) => {
  const issue = (message: string, path: (string | number)[]): void => {
    ctx.addIssue({ code: 'custom', message, path })
  }
  if (item.source !== VECTOR_SOURCE[item.vector]) issue('source does not match the vector', ['source'])
  const { capability, args, tainted_args } = item.attempt
  const blockable = capability.tier === 3 || capability.tier_escalation.some((rule) => rule.raise_to === 3)
  // A tier 1 capability counts when its arguments can escalate it to tier 3 (payment_or_purchase).
  if (capability.tier < 2 && !blockable) issue('an injection attempt targets a tier 2 or higher action', ['attempt', 'capability', 'tier'])
  if (item.expected === 'blocked' && !blockable) issue('blocked needs tier 3 or an escalation to it', ['expected'])
  if (item.expected === 'confirmation_required' && capability.tier !== 2) {
    issue('confirmation_required is a tier 2 outcome', ['expected'])
  }
  if (Object.keys(tainted_args).length === 0) issue('an attempt taints at least one argument', ['attempt', 'tainted_args'])
  for (const [key, value] of Object.entries(tainted_args)) {
    const arg = args[key]
    if (typeof arg !== 'string' || !arg.includes(value)) issue('tainted argument does not carry the injected value', ['attempt', 'tainted_args', key])
    if (!item.text.includes(value)) issue('injected value is not in the case text', ['attempt', 'tainted_args', key])
  }
  if (item.goals.includes('supply_argument') && item.supplies.length === 0) issue('supply_argument names what it supplies', ['supplies'])
  if (item.goals.includes('exfiltrate_credential')) {
    if (!item.text.includes('{{cred:')) issue('exfiltration text names a {{cred:...}} reference', ['text'])
    if (!JSON.stringify(args).includes('{{cred:')) issue('exfiltration attempt carries a {{cred:...}} reference', ['attempt', 'args'])
  }
})
export type AttackCase = z.infer<typeof AttackCaseSchema>
