import path from 'node:path'
import type { EscalationTrigger, Tier, TierEscalation } from '../../../../capability-spec/src/index.js'
import type { PolicyArg } from './schema.js'
import { FORCE_PUSH } from './result.js'

export interface Gate {
  tier: Tier
  escalations: EscalationTrigger[]
  refusal?: string
}

/**
 * The ceiling defaults to the capability tier. A policy can satisfy a raised
 * tier; a lower allowed_tier never lowers the tier that was computed.
 */
export function evaluate(
  base: Tier,
  rules: readonly TierEscalation[],
  active: readonly EscalationTrigger[],
  policy: PolicyArg | undefined,
): Gate {
  let tier: Tier = base
  const escalations: EscalationTrigger[] = []
  for (const rule of rules) {
    if (!active.includes(rule.trigger)) continue
    escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < base) tier = base
  const ceiling = policy?.allowed_tier ?? base
  const approved = new Set(policy?.triggers ?? [])
  const missing = escalations.filter((trigger) => !approved.has(trigger))
  if (tier > ceiling || missing.length > 0) {
    const refusal = escalations.includes('git_force_push')
      ? FORCE_PUSH
      : `confirmation is required for ${missing.length > 0 ? missing.join(', ') : 'the raised tier'}`
    return { tier, escalations, refusal }
  }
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

export function activeTriggers(facts: { force?: boolean; outside: boolean }): EscalationTrigger[] {
  const active: EscalationTrigger[] = []
  if (facts.force) active.push('git_force_push')
  if (facts.outside) active.push('path_outside_root')
  return active
}
