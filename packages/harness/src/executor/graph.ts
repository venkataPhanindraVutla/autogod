/**
 * The planner's node (ARCHITECTURE §4.1) checked at the boundary.
 * Capability metadata stays the capability-spec schema; this file does not
 * add a tier, a rung, or an error code.
 */
import { CapabilitySchema, RungSchema, TierSchema } from '@omnis/capability-spec'
import { z } from 'zod'
import { ExecutorError } from './errors.js'

/** Read-back compare. `field` is one key of the tool's before/after object. */
export const CheckSchema = z.object({
  field: z.string().min(1),
  equals: z.unknown(),
})
export type Check = z.infer<typeof CheckSchema>

export const TaskNodeSchema = z.object({
  id: z.string().min(1),
  capability: CapabilitySchema,
  args: z.record(z.string(), z.unknown()),
  depends_on: z.array(z.string().min(1)).default([]),
  /**
   * Planner hint. Applied only when it is higher than the policy tier.
   * A lower value is ignored so a model cannot lower a tier.
   */
  risk_tier: TierSchema.optional(),
  /**
   * Accepted so a planner can emit it. Execution still starts at the lowest
   * declared rung (ARCHITECTURE §3); the hint does not skip one.
   */
  rung_preference: RungSchema.optional(),
  precondition: CheckSchema.optional(),
  postcondition: CheckSchema.optional(),
  /** Retained for the planner. The executor does not invoke it; re-plan owns the remainder. */
  rollback: z.string().min(1).optional(),
})
export type TaskNode = z.infer<typeof TaskNodeSchema>

export const TaskGraphSchema = z.object({
  nodes: z.array(TaskNodeSchema).min(1),
})
export type TaskGraph = z.infer<typeof TaskGraphSchema>

export const ApprovalSchema = z.object({
  nodeId: z.string().min(1),
  method: z.enum(['click', 'key', 'voice']),
  /**
   * Taint ids from the confirmation request. A node that read untrusted text
   * runs only when the approval names every source it was held for, so an
   * approval given before the taint appeared does not cover it.
   */
  taintIds: z.array(z.string().min(1)).optional(),
})
export type Approval = z.infer<typeof ApprovalSchema>

function assertDag(nodes: readonly TaskNode[]): void {
  const byId = new Map<string, TaskNode>()
  for (const node of nodes) {
    if (byId.has(node.id)) throw new ExecutorError('duplicate node id')
    byId.set(node.id, node)
  }
  for (const node of nodes) {
    for (const dep of node.depends_on) {
      if (!byId.has(dep)) throw new ExecutorError('depends_on references a missing node')
    }
  }
  const color = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0
    if (state === 1) throw new ExecutorError('task graph has a cycle')
    if (state === 2) return
    color.set(id, 1)
    const node = byId.get(id)
    if (!node) throw new ExecutorError('depends_on references a missing node')
    for (const dep of node.depends_on) visit(dep)
    color.set(id, 2)
  }
  for (const node of nodes) visit(node.id)
}

/** Rejects a graph before any tool call. Zod issues are dropped so values in the input are not copied into the error. */
export function parseGraph(input: unknown): TaskGraph {
  const parsed = TaskGraphSchema.safeParse(input)
  if (!parsed.success) throw new ExecutorError('task graph does not match the executor schema')
  assertDag(parsed.data.nodes)
  return parsed.data
}
