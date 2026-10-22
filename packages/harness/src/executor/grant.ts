/**
 * ADR-0011. The harness owns every safety input a tool sees: the grant it is
 * called with, the key that makes the call idempotent, and (until T-025) the
 * legacy argument fields some tools still read their ceiling from.
 */
import { createHash } from 'node:crypto'
import {
  RESERVED_ARG_KEYS,
  type EscalationTrigger,
  type Grant,
  type GrantMethod,
  type Tier,
} from '@omnis/capability-spec'

/** The reserved keys present at the top level of `args`. Empty when the plan is clean. */
export function reservedKeysIn(args: Readonly<Record<string, unknown>>): string[] {
  return RESERVED_ARG_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(args, key))
}

export interface GrantInput {
  tier: Tier
  triggers: readonly EscalationTrigger[]
  method: GrantMethod
  roots: readonly string[]
  orgDomains: readonly string[]
  taskId: string
  nodeId: string
}

/**
 * Tier 3 is only ever covered by a click or a key press. A grant that claims
 * otherwise is a bug in the caller, so it throws instead of being issued.
 */
export function buildGrant(input: GrantInput): Grant {
  if (input.tier >= 3 && input.method !== 'click' && input.method !== 'key') {
    throw new Error('a tier 3 grant requires a click or a key press')
  }
  return {
    tier: input.tier,
    triggers: [...new Set(input.triggers)],
    method: input.method,
    roots: [...input.roots],
    org_domains: [...input.orgDomains],
    task_id: input.taskId,
    node_id: input.nodeId,
  }
}

/** The grant of a tier probe: tier 0, automatic. A dry run has no effect, so this covers nothing. */
export function probeGrant(input: { roots: readonly string[]; orgDomains: readonly string[]; taskId: string; nodeId: string }): Grant {
  return buildGrant({ tier: 0, triggers: [], method: 'auto', ...input })
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, inner]) => inner !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonicalJson(inner)}`).join(',')}}`
}

/**
 * The per-call idempotency key: stable across a retry and a resume of the same
 * node, different for another node, another task, other arguments or another
 * granted tier. The capability's metadata key is a declaration, never a call key.
 */
export function idempotencyKeyFor(input: { taskId: string; nodeId: string; args: Record<string, unknown>; tier: Tier }): string {
  const hash = createHash('sha256')
  hash.update(canonicalJson([input.taskId, input.nodeId, input.args, input.tier]))
  return hash.digest('hex')
}

/**
 * BRIDGE until T-025 lands; T-025 deletes this function.
 *
 * Tools that still read their safety inputs from arguments get them here,
 * written by the harness from the grant, after the planner's reserved keys
 * were rejected. Only keys the tool's schema declares are written: a strict
 * schema would refuse the others. `resend_confirmed` and `bin` are never
 * written, so a plan cannot reach a re-send or choose an executable.
 *
 * `accepted` is the set of property names the tool advertises. Without it the
 * arguments are returned unchanged.
 *
 * `policy` is written only when the grant goes beyond what the tool grants itself
 * by default (a tier above the capability's own, or approved triggers). Absent,
 * the tool's own ceiling is its base tier with no trigger approved, which is never
 * wider than the grant. Writing `allowed_tier: grant.tier` unconditionally would
 * put a tier-1 tool's ceiling below the tier-2 shell it wraps and refuse it.
 */
export function legacyArgsFromGrant(
  args: Record<string, unknown>,
  grant: Grant,
  accepted: ReadonlySet<string> | undefined,
  baseTier: Tier,
): Record<string, unknown> {
  if (!accepted) return args
  const out: Record<string, unknown> = { ...args }
  if (accepted.has('policy') && (grant.tier > baseTier || grant.triggers.length > 0)) out.policy = { allowed_tier: grant.tier, triggers: [...grant.triggers] }
  if (accepted.has('roots')) out.roots = [...grant.roots]
  if (accepted.has('org_domains')) out.org_domains = [...grant.org_domains]
  if (accepted.has('confirmed') && grant.tier === 3 && (grant.method === 'click' || grant.method === 'key')) {
    out.confirmed = true
  }
  return out
}
