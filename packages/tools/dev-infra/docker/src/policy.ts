import type { EscalationTrigger, Tier } from '@omnis/capability-spec'

export interface PolicyDecision {
  allowed_tier: Tier
  triggers: readonly EscalationTrigger[]
}

export interface Assessed {
  tier: Tier
  escalations: EscalationTrigger[]
  confirmed: boolean
  explanation?: string
}

/**
 * The declared tier is the floor. A supplied allowed_tier can refuse a call;
 * it cannot make the call run as a lower tier. Tier 3 (prune) does not run
 * on the base ceiling alone: an omitted policy would otherwise count as approval.
 */
export function assessTier(
  base: Tier,
  rules: readonly { trigger: EscalationTrigger; raise_to: Tier }[],
  fired: readonly EscalationTrigger[],
  policy: PolicyDecision | undefined,
): Assessed {
  let tier: Tier = base
  const escalations: EscalationTrigger[] = []
  for (const rule of rules) {
    if (!fired.includes(rule.trigger)) continue
    if (!escalations.includes(rule.trigger)) escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < base) tier = base
  const missing = policy ? escalations.filter((trigger) => !policy.triggers.includes(trigger)) : []
  if (tier >= 3 && !policy) {
    return {
      tier,
      escalations,
      confirmed: false,
      explanation: 'tier 3 requires confirmation before the CLI runs',
    }
  }
  if (policy && (policy.allowed_tier < tier || missing.length > 0)) {
    return {
      tier,
      escalations,
      confirmed: false,
      explanation: 'confirmation refused the raised tier',
    }
  }
  if (!policy && tier > base) {
    return {
      tier,
      escalations,
      confirmed: false,
      explanation: 'confirmation refused the raised tier',
    }
  }
  return { tier, escalations, confirmed: true }
}
