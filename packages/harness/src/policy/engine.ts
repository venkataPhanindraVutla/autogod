import {
  CapabilitySchema,
  type Capability,
  type EscalationTrigger,
  type Tier,
} from '@omnis/capability-spec'
import { z } from 'zod'
import { PolicyError } from './errors.js'
import { exactTargets, triggerMatches } from './match.js'

export const PolicyNodeSchema = z.object({
  id: z.string().min(1),
  capability: CapabilitySchema,
  args: z.record(z.string(), z.unknown()),
})
export type PolicyNode = z.infer<typeof PolicyNodeSchema>

export const PolicyContextSchema = z.object({
  roots: z.array(z.string()).default([]),
  orgDomains: z.array(z.string()).default([]),
  /**
   * ARCHITECTURE §6: tier 2 is auto-with-notification, or a confirmation,
   * depending on the user mode. Tier 3 always confirms.
   */
  tier2Mode: z.enum(['notify', 'ask']).default('notify'),
})
export type PolicyContext = z.infer<typeof PolicyContextSchema>

export interface NodeDecision {
  nodeId: string
  baseTier: Tier
  tier: Tier
  escalations: EscalationTrigger[]
  targets: string[]
  confirmation: 'auto' | 'notify' | 'confirm'
  /** Tier 3 is never voice-approvable. Tier 2 may be, when it confirms. */
  voiceCanApprove: boolean
}

export interface ConfirmationRequest {
  nodeId: string
  tier: Tier
  targets: string[]
  voiceCanApprove: false | boolean
  escalations: EscalationTrigger[]
}

export interface GraphPass {
  decisions: NodeDecision[]
  confirmations: ConfirmationRequest[]
  notifications: Array<{ nodeId: string; tier: Tier; targets: string[] }>
}

function classify(capability: Capability, args: Record<string, unknown>, context: PolicyContext): {
  tier: Tier
  escalations: EscalationTrigger[]
} {
  let tier: Tier = capability.tier
  const escalations: EscalationTrigger[] = []
  for (const rule of capability.tier_escalation) {
    if (!triggerMatches(rule.trigger, args, context)) continue
    escalations.push(rule.trigger)
    if (rule.raise_to > tier) tier = rule.raise_to
  }
  if (tier < capability.tier) tier = capability.tier
  return { tier, escalations }
}

function decide(node: PolicyNode, context: PolicyContext): NodeDecision {
  const { tier, escalations } = classify(node.capability, node.args, context)
  let confirmation: NodeDecision['confirmation'] = 'auto'
  if (tier >= 3) confirmation = 'confirm'
  else if (tier === 2) confirmation = context.tier2Mode === 'ask' ? 'confirm' : 'notify'
  return {
    nodeId: node.id,
    baseTier: node.capability.tier,
    tier,
    escalations,
    targets: exactTargets(node.args),
    confirmation,
    voiceCanApprove: tier < 3 && confirmation === 'confirm',
  }
}

/**
 * Whole-graph pass. Every node is classified before a confirmation list is
 * returned. An invalid node throws, so a later tier-3 node cannot be dropped
 * by skipping a bad earlier one.
 */
export function evaluateGraph(input: readonly unknown[], contextInput: unknown = {}): GraphPass {
  const context = PolicyContextSchema.parse(contextInput)
  const seen = new Set<string>()
  const decisions: NodeDecision[] = []
  for (const raw of input) {
    const parsed = PolicyNodeSchema.safeParse(raw)
    if (!parsed.success) {
      throw new PolicyError('a graph node does not match the capability contract')
    }
    if (seen.has(parsed.data.id)) {
      throw new PolicyError(`duplicate node id ${parsed.data.id}`)
    }
    seen.add(parsed.data.id)
    decisions.push(decide(parsed.data, context))
  }
  const confirmations: ConfirmationRequest[] = []
  const notifications: GraphPass['notifications'] = []
  for (const decision of decisions) {
    if (decision.confirmation === 'confirm') {
      confirmations.push({
        nodeId: decision.nodeId,
        tier: decision.tier,
        targets: decision.targets,
        voiceCanApprove: decision.tier >= 3 ? false : decision.voiceCanApprove,
        escalations: decision.escalations,
      })
    } else if (decision.confirmation === 'notify') {
      notifications.push({
        nodeId: decision.nodeId,
        tier: decision.tier,
        targets: decision.targets,
      })
    }
  }
  return { decisions, confirmations, notifications }
}
