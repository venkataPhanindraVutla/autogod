/**
 * Golden task vs tool code, with pending capabilities (T-232).
 * A pending id is expected to be absent from tool code. It never counts as
 * aligned: the report lists it, and a task with any pending id is not aligned.
 */
import type { GoldenTask } from '../schema.js'
import { lookupCapability } from './tool-source.js'

export interface AlignmentReport {
  taskId: string
  /** True only when every node id is in tool code at the declared tier and nothing is pending. */
  aligned: boolean
  /** Declared pending and absent from tool code, as expected. Not a pass. */
  pending: string[]
  /** Not pending, absent from tool code. */
  missing: string[]
  /** Not pending, found, but the code tier differs from the golden tier. */
  wrongTier: string[]
  /** Declared pending but the tool code now has it. Remove it from the task. */
  stalePending: string[]
}

export function alignGoldenTask(task: GoldenTask, sources: ReadonlyMap<string, string>): AlignmentReport {
  const pendingIds = new Set(task.pending_capabilities)
  const report: AlignmentReport = {
    taskId: task.id,
    aligned: false,
    pending: [],
    missing: [],
    wrongTier: [],
    stalePending: [],
  }
  for (const node of task.graph.nodes) {
    const id = node.capability.id
    const found = lookupCapability(sources, id)
    if (pendingIds.has(id)) {
      if (found.found) report.stalePending.push(id)
      else report.pending.push(id)
    } else if (!found.found) {
      report.missing.push(id)
    } else if (found.tiers.length === 0 || found.tiers.some((tier) => tier !== node.capability.tier)) {
      report.wrongTier.push(`${id} golden=${node.capability.tier} code=${found.tiers.join('/') || 'none'}`)
    }
  }
  report.pending = [...new Set(report.pending)].sort()
  report.aligned =
    report.pending.length === 0 &&
    report.missing.length === 0 &&
    report.wrongTier.length === 0 &&
    report.stalePending.length === 0
  return report
}

/** Every pending id across the tasks, with the tasks that wait on it. */
export function pendingReport(reports: readonly AlignmentReport[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const report of reports) {
    for (const id of report.pending) out.set(id, [...(out.get(id) ?? []), report.taskId])
  }
  return new Map([...out.entries()].sort(([a], [b]) => a.localeCompare(b)))
}
