import path from 'node:path'
import { homedir } from 'node:os'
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

/** Same shape as the policy engine: prod, production, and prod-* / prod_*. */
const PROD_PROFILE = /^(prod|production)([_-].*)?$/i

export function isProdProfile(profile: string): boolean {
  return PROD_PROFILE.test(profile)
}

/** Credentials live under the real home. config_dir has to be a temp directory. */
export function isHomePath(candidate: string): boolean {
  const home = path.resolve(homedir())
  const resolved = path.resolve(candidate)
  return resolved === home || resolved.startsWith(`${home}${path.sep}`)
}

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
