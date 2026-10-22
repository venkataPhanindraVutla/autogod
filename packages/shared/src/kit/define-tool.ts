import { ContractError } from '../errors.js'
import { assertCapabilityContract } from './contract.js'
import type { ArgsSchema, TierEscalationBody, ToolContext, ToolDefinition, ToolResultBody } from './types.js'

const ID = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/
const RUNGS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const

export interface DefineToolInput {
  id: string
  description: string
  tier: 0 | 1 | 2 | 3
  rungs: readonly string[]
  dry_run: boolean
  idempotency_key: string
  tier_escalation?: readonly TierEscalationBody[]
  args: ArgsSchema
  run: (args: unknown, ctx: ToolContext) => Promise<ToolResultBody>
}

/**
 * One definition: the same object is what the contract helper checks and
 * what the stdio server advertises. Shared does not import capability-spec;
 * callers pass the metadata they already built there.
 */
export function defineTool(spec: DefineToolInput): ToolDefinition {
  assertCapabilityContract(spec)
  if (!ID.test(spec.id)) {
    throw new ContractError(`capability id "${spec.id}" is not domain.verb`)
  }
  if (spec.description.trim().length === 0) {
    throw new ContractError('description is missing')
  }
  if (spec.rungs.length === 0) {
    throw new ContractError('rungs are missing')
  }
  for (let i = 0; i < spec.rungs.length; i += 1) {
    const rung = spec.rungs[i]
    if (!rung || !RUNGS.includes(rung as (typeof RUNGS)[number])) {
      throw new ContractError('rungs must be T0–T5')
    }
    if (i > 0) {
      const previous = RUNGS.indexOf(spec.rungs[i - 1] as (typeof RUNGS)[number])
      const current = RUNGS.indexOf(rung as (typeof RUNGS)[number])
      if (current <= previous) throw new ContractError('rungs are listed lowest first')
    }
  }
  if (typeof spec.args.parse !== 'function' || typeof spec.args.toJSONSchema !== 'function') {
    throw new ContractError('args must provide parse and toJSONSchema')
  }
  return {
    id: spec.id,
    description: spec.description,
    tier: spec.tier,
    rungs: [...spec.rungs],
    dry_run: spec.dry_run,
    idempotency_key: spec.idempotency_key,
    tier_escalation: [...(spec.tier_escalation ?? [])],
    args: spec.args,
    run: spec.run,
  }
}
