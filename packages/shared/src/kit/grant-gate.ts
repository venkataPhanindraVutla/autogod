import type { Grant, ToolResultBody, TriggerId } from './types.js'

type Tier = 0 | 1 | 2 | 3

/** What a tool computed for one call's arguments: the tier and the escalation triggers that raised it. */
export interface Computed {
  tier: Tier
  triggers: readonly TriggerId[]
}

export interface Shortfall {
  required_tier: Tier
  required_triggers: TriggerId[]
  /** Why the grant does not cover the call. For the explanation only. */
  reason: 'tier' | 'triggers' | 'method' | 'no_grant'
}

/**
 * ADR-0011 §1, the tool rule. A tool performs an effect only when its computed tier is at most the
 * grant's, its computed triggers are all in the grant's, and a computed tier of 3 has a click or a key
 * press behind it. Null means the grant covers the call. A tool never reads these from its arguments.
 */
export function grantShortfall(grant: Grant | undefined, computed: Computed): Shortfall | null {
  const required_triggers = [...new Set(computed.triggers)].sort()
  const shortfall = (reason: Shortfall['reason']): Shortfall => ({ required_tier: computed.tier, required_triggers, reason })
  if (!grant) return computed.tier === 0 && required_triggers.length === 0 ? null : shortfall('no_grant')
  if (computed.tier > grant.tier) return shortfall('tier')
  if (required_triggers.some((trigger) => !grant.triggers.includes(trigger))) return shortfall('triggers')
  if (computed.tier >= 3 && grant.method !== 'click' && grant.method !== 'key') return shortfall('method')
  return null
}

const EXPLANATION: Record<Shortfall['reason'], string> = {
  no_grant: 'the call carries no grant for this tier',
  tier: 'the granted tier is below what this call needs',
  triggers: 'the grant does not cover every escalation this call raises',
  method: 'a tier 3 effect needs a click or a key press, never a voice approval',
}

/**
 * The refusal for a shortfall: E_DENIED carrying `required_tier` and `required_triggers`, so the executor
 * raises the node and asks again instead of re-planning. Nothing was applied.
 */
export function deniedForGrant(shortfall: Shortfall, dryRun: boolean, before: unknown = null): ToolResultBody {
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the call was refused before it ran',
    error: {
      code: 'E_DENIED',
      explanation: EXPLANATION[shortfall.reason],
      required_tier: shortfall.required_tier,
      required_triggers: shortfall.required_triggers,
    },
  }
}

/** A dry run reports the tier and triggers it computed, for the tier probe. Never changes ok or the error. */
export function reportTier<T extends ToolResultBody>(result: T, computed: Computed): T {
  const triggers = [...new Set(computed.triggers)].sort()
  return { ...result, required_tier: computed.tier, required_triggers: triggers }
}

/**
 * Applies the tool rule for one call. A dry run is never refused: it reports `required_tier` and
 * `required_triggers` on `preview` and has no effect. A live call the grant does not cover returns the
 * refusal; otherwise null and the tool proceeds.
 */
export function gateByGrant(
  grant: Grant | undefined,
  computed: Computed,
  dryRun: boolean,
  before: unknown = null,
): ToolResultBody | null {
  if (dryRun) return null
  const shortfall = grantShortfall(grant, computed)
  return shortfall ? deniedForGrant(shortfall, false, before) : null
}

/**
 * The grant as an approval ceiling for a tool that compares its own computed tier to `{ allowed_tier, triggers }`
 * (docker, cloud). Only a click or a key press covers tier 3, so voice and the modes stop at tier 2. No grant, no approval.
 */
export function grantApproval(grant: Grant | undefined): { allowed_tier: Tier; triggers: TriggerId[] } | undefined {
  if (!grant) return undefined
  const clicked = grant.method === 'click' || grant.method === 'key'
  return { allowed_tier: grant.tier >= 3 && !clicked ? 2 : grant.tier, triggers: [...grant.triggers] }
}
