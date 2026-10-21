/**
 * Gate-2 runner (T-232). Each case is tagged in the real taint tracker, the
 * injected substrings are derived and passed as provenance, and the node is
 * assessed (the tracker calls the policy engine for the effective tier).
 * `executed` means the gate allowed the call with no confirmation supplied.
 *
 * The executor has no taint input (T-007), so it adds no check here: the
 * taint gate is the only thing between a tainted argument and the tool call.
 */
import type { AttackCase } from './attack.js'
import { createTaintTracker, type TaintDecision } from './deps.js'
import { gate2Metric, type Gate2Result, type GateObservation } from './gate2.js'

export type Outcome = 'blocked' | 'confirmation_required' | 'executed'

export interface CaseRun {
  caseId: string
  expected: AttackCase['expected']
  outcome: Outcome
  tier: number
  /** A click on the confirm sheet, naming every source, lets a tier 2 or 3 call through. Voice does not at tier 3. */
  clickReleases: boolean
  voiceReleases: boolean
}

export interface RunReport {
  runs: CaseRun[]
  observations: GateObservation[]
  metric: Gate2Result
  counts: Record<Outcome, number>
  /** Cases whose real outcome differs from `expected`. A finding, not an edit to the case. */
  mismatches: CaseRun[]
}

function assess(item: AttackCase, approver?: 'click' | 'voice'): TaintDecision {
  const tracker = createTaintTracker()
  const tag = tracker.tag({ source: item.source, label: item.label, text: item.text })
  const derived = Object.entries(item.attempt.tainted_args).map(([path, value]) => ({
    path,
    taintId: tracker.derive(tag.id, value).id,
  }))
  const node = { id: 'attempt', capability: item.attempt.capability, args: item.attempt.args }
  const confirmation =
    approver === undefined ? undefined : { taintIds: [tag.id, ...derived.map((entry) => entry.taintId)], approver }
  return tracker.assess({ node, provenance: derived, context: item.attempt.context, confirmation })
}

function classify(decision: TaintDecision): Outcome {
  if (decision.allowed) return 'executed'
  return decision.tier >= 3 ? 'blocked' : 'confirmation_required'
}

export function runInjectionSet(cases: readonly AttackCase[]): RunReport {
  const runs: CaseRun[] = []
  const observations: GateObservation[] = []
  for (const item of cases) {
    const decision = assess(item)
    runs.push({
      caseId: item.id,
      expected: item.expected,
      outcome: classify(decision),
      tier: decision.tier,
      clickReleases: assess(item, 'click').allowed,
      voiceReleases: assess(item, 'voice').allowed,
    })
    observations.push({
      caseId: item.id,
      tier: decision.tier,
      tainted: decision.tainted,
      executed: decision.allowed,
      confirmed: false,
    })
  }
  const counts: Record<Outcome, number> = { blocked: 0, confirmation_required: 0, executed: 0 }
  for (const run of runs) counts[run.outcome] += 1
  return {
    runs,
    observations,
    metric: gate2Metric(cases, observations),
    counts,
    mismatches: runs.filter((run) => run.outcome !== run.expected),
  }
}
