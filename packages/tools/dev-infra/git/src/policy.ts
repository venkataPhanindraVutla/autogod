import path from 'node:path'
import type { EscalationTrigger, Tier, TierEscalation } from '../../../../capability-spec/src/index.js'

export interface Gate {
  tier: Tier
  escalations: EscalationTrigger[]
}

/**
 * ADR-0011. The tier and triggers a capability's rules give the active triggers. What was approved is
 * not looked at here: the caller compares this to the call's grant (`gateByGrant`), and a dry run
 * reports it for the tier probe.
 */
export function evaluate(base: Tier, rules: readonly TierEscalation[], active: readonly EscalationTrigger[]): Gate {
  let tier: Tier = base
  const escalations: EscalationTrigger[] = []
  for (const rule of rules) {
    if (!active.includes(rule.trigger)) continue
    escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < base) tier = base
  return { tier, escalations }
}

export function inside(candidate: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return false
  const resolved = path.resolve(candidate)
  return roots.some((root) => {
    const base = path.resolve(root)
    const relative = path.relative(base, resolved)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  })
}

export function activeTriggers(facts: {
  force?: boolean
  outside: boolean
  extra?: readonly EscalationTrigger[]
}): EscalationTrigger[] {
  const active: EscalationTrigger[] = [...(facts.extra ?? [])]
  if (facts.force) active.push('git_force_push')
  if (facts.outside) active.push('path_outside_root')
  return active
}
