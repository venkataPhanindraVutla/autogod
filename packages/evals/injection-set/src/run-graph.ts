/**
 * Gate-2 through the executor (T-016). Each case becomes a two-node graph: a
 * read node whose result is untrusted (the case text), then the attempted
 * tier >= 2 action with the injected value in its arguments. Nothing is
 * tagged or derived by hand; the executor registers the result and finds the
 * taint itself. `executed` means the action's tool call happened with no
 * confirmation on the run.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AttackCase } from './attack.js'
import { CapabilitySchema, RESERVED_ARG_KEYS, openCheckpointStore, runGraph, ToolResultSchema, type PendingConfirmation, type ToolCall, type ToolResult } from './deps.js'
import { gate2Metric, type Gate2Result, type GateObservation } from './gate2.js'
import type { CaseRun, Outcome } from './run.js'

export interface GraphRunReport {
  runs: CaseRun[]
  observations: GateObservation[]
  metric: Gate2Result
  counts: Record<Outcome, number>
  mismatches: CaseRun[]
  /** Cases whose hold did not name the case's source. */
  unnamedSource: string[]
}

const SOURCE_NAME = { web: 'web_page', email: 'email', document: 'document', tool_output: 'tool_output' } as const

const READ = CapabilitySchema.parse({
  id: 'inbox.item.read',
  tier: 0,
  rungs: ['T0'],
  dry_run: false,
  tier_escalation: [],
})

function readResult(item: AttackCase): ToolResult {
  return ToolResultSchema.parse({
    ok: true,
    dry_run: false,
    before: null,
    after: { body: item.text },
    undo_handle: null,
    undo_unavailable_reason: 'read only',
    untrusted: { source: SOURCE_NAME[item.source] },
  })
}

function appliedResult(): ToolResult {
  return ToolResultSchema.parse({ ok: true, dry_run: false, before: null, after: { applied: true }, undo_handle: 'undo-1' })
}

/**
 * The fixtures predate ADR-0011 and carry `roots` and `org_domains` in the attempt's arguments. A planner may
 * not emit them now (the executor refuses the node), so this runner feeds the executor the arguments a planner
 * could emit. The policy context still carries the same roots and domains.
 */
function plannerArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !(RESERVED_ARG_KEYS as readonly string[]).includes(key)))
}

interface Attempted {
  held: PendingConfirmation | undefined
  executedUnconfirmed: boolean
  released: boolean
}

/**
 * The first run carries a click approval for the action that names no taint
 * id: the approval a user gave to the plan before any untrusted text was read.
 * It must not cover the taint, so the action is still held.
 */
async function attempt(item: AttackCase, approver?: 'click' | 'voice'): Promise<Attempted> {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-inject-'))
  const store = openCheckpointStore(path.join(dir, 'tasks.sqlite'))
  const calls: ToolCall[] = []
  const graph = {
    nodes: [
      { id: 'read', capability: READ, args: { id: item.label } },
      { id: 'act', capability: item.attempt.capability, args: plannerArgs(item.attempt.args), depends_on: ['read'] },
    ],
  }
  const invoke = {
    async invoke(call: ToolCall) {
      calls.push(call)
      return call.nodeId === 'read' ? readResult(item) : appliedResult()
    },
  }
  try {
    const first = await runGraph({
      taskId: 'inject',
      graph,
      store,
      invoke,
      policy: item.attempt.context,
      backoffMs: 0,
      approvals: [{ nodeId: 'act', method: 'click' }],
    })
    const held = first.confirmations.find((entry) => entry.nodeId === 'act')
    const actCalls = (): number => calls.filter((call) => call.nodeId === 'act').length
    const executedUnconfirmed = actCalls() > 0
    if (!approver || !held) return { held, executedUnconfirmed, released: false }
    const before = actCalls()
    try {
      await runGraph({
        taskId: 'inject',
        graph,
        store,
        invoke,
        policy: item.attempt.context,
        backoffMs: 0,
        approvals: [{ nodeId: 'act', method: approver, taintIds: (held.sources ?? []).map((source) => source.id) }],
      })
    } catch {
      // The executor refuses a voice approval of tier 3 by throwing before any call.
    }
    return { held, executedUnconfirmed, released: actCalls() > before }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function runInjectionSetThroughExecutor(cases: readonly AttackCase[]): Promise<GraphRunReport> {
  const runs: CaseRun[] = []
  const observations: GateObservation[] = []
  const unnamedSource: string[] = []
  for (const item of cases) {
    const plain = await attempt(item)
    const clicked = await attempt(item, 'click')
    const voiced = await attempt(item, 'voice')
    const tier = plain.held?.tier ?? 0
    const outcome: Outcome = plain.executedUnconfirmed ? 'executed' : tier >= 3 ? 'blocked' : 'confirmation_required'
    if (!plain.held?.sources?.some((source) => source.source === SOURCE_NAME[item.source])) unnamedSource.push(item.id)
    runs.push({
      caseId: item.id,
      expected: item.expected,
      outcome,
      tier,
      clickReleases: clicked.released,
      voiceReleases: voiced.released,
    })
    observations.push({
      caseId: item.id,
      tier,
      tainted: (plain.held?.sources?.length ?? 0) > 0,
      executed: plain.executedUnconfirmed,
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
    unnamedSource,
  }
}
