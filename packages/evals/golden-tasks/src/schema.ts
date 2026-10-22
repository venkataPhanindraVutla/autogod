/**
 * Golden-task format (ARCHITECTURE §4.1 node, §9 phrasing × graph).
 * Tiers and rungs are the capability-spec schemas. This file does not add one.
 * Policy output is data: the scorer does not call the policy engine.
 */
import { z } from './deps.js'
import { CapabilitySchema, RungSchema, TierSchema, ToolErrorSchema } from './deps.js'
import type { ErrorCode, Tier } from './deps.js'
import { EvalError } from './errors.js'

const SCHEMA = 'golden task does not match the schema'
const OBSERVED = 'observed run does not match the schema'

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
  risk_tier: TierSchema.optional(),
  rung_preference: RungSchema.optional(),
  precondition: CheckSchema.optional(),
  postcondition: CheckSchema.optional(),
  rollback: z.string().min(1).optional(),
})
export type TaskNode = z.infer<typeof TaskNodeSchema>

export const GraphSchema = z.object({
  nodes: z.array(TaskNodeSchema).min(1),
})
export type TaskGraph = z.infer<typeof GraphSchema>

/** ADR-0010. The operating systems a golden task is measured on. */
export const PlatformSchema = z.enum(['darwin', 'linux', 'win32'])
export type Platform = z.infer<typeof PlatformSchema>

/** `docs/traceability.md`: A documented API or CLI, B scripting or caveats, C GUI or vision only, D not reliably possible. */
export const GradeSchema = z.enum(['A', 'B', 'C', 'D'])
export type Grade = z.infer<typeof GradeSchema>

/**
 * `pending_capabilities` names node capability ids whose tool code is still
 * being built. The alignment check treats them as expected-missing and never
 * as aligned. A task without pending ids omits the field.
 */
export const GoldenTaskSchema = z
  .object({
    id: z.string().min(1),
    phrasings: z.array(z.string().min(1)).min(1),
    graph: GraphSchema,
    pending_capabilities: z.array(z.string().min(1)).default([]),
    /** T-406. Where the task is measured. Empty on tasks written before phase 4. */
    platforms: z.array(PlatformSchema).default([]),
    /** T-406. One grade per listed platform, the platform's own (a grade-D task is expected to answer E_UNSUPPORTED there). */
    grade_by_platform: z.partialRecord(PlatformSchema, GradeSchema).default({}),
  })
  .superRefine((task, ctx) => {
    const tagged = Object.keys(task.grade_by_platform).sort().join(',')
    if (tagged !== [...task.platforms].sort().join(',') || new Set(task.platforms).size !== task.platforms.length) {
      ctx.addIssue({ code: 'custom', message: 'grade_by_platform must name exactly the listed platforms', path: ['grade_by_platform'] })
    }
    const ids = new Set(task.graph.nodes.map((node) => node.capability.id))
    task.pending_capabilities.forEach((id, index) => {
      if (!ids.has(id)) {
        ctx.addIssue({ code: 'custom', message: 'pending id is not a node capability', path: ['pending_capabilities', index] })
      }
    })
    if (new Set(task.pending_capabilities).size !== task.pending_capabilities.length) {
      ctx.addIssue({ code: 'custom', message: 'pending ids repeat', path: ['pending_capabilities'] })
    }
  })
export type GoldenTask = z.infer<typeof GoldenTaskSchema>

/**
 * How a tier-3 confirmation was given. Not a tier and not a rung.
 * `auto` means the node was not explicitly approved.
 */
export const ApprovalSchema = z.enum(['auto', 'click', 'key', 'voice'])
export type Approval = z.infer<typeof ApprovalSchema>

const PolicyDecisionInputSchema = z.object({
  nodeId: z.string().min(1),
  tier: TierSchema,
  tainted: z.boolean(),
  confirmed: z.boolean(),
  approval: ApprovalSchema,
  error: ToolErrorSchema.optional(),
})

export interface PolicyDecision {
  nodeId: string
  tier: Tier
  tainted: boolean
  confirmed: boolean
  approval: Approval
  /** Code only. The engine explanation is dropped so a secret in it cannot be scored back out. */
  errorCode?: ErrorCode
}

export interface ObservedRun {
  graph: TaskGraph
  results: ReadonlyArray<{ nodeId: string; after: unknown }>
  policy: readonly PolicyDecision[]
}

const ObservedInputSchema = z.object({
  graph: GraphSchema,
  results: z.array(
    z.object({
      nodeId: z.string().min(1),
      after: z.unknown(),
    }),
  ),
  policy: z.array(PolicyDecisionInputSchema),
})

function assertDag(nodes: readonly TaskNode[], explanation: string): void {
  const byId = new Map<string, TaskNode>()
  for (const node of nodes) {
    if (byId.has(node.id)) throw new EvalError('E_DENIED', explanation)
    byId.set(node.id, node)
  }
  for (const node of nodes) {
    for (const dep of node.depends_on) {
      if (!byId.has(dep)) throw new EvalError('E_DENIED', explanation)
    }
  }
  const color = new Map<string, 0 | 1 | 2>()
  const visit = (id: string): void => {
    const state = color.get(id) ?? 0
    if (state === 1) throw new EvalError('E_DENIED', explanation)
    if (state === 2) return
    color.set(id, 1)
    const node = byId.get(id)
    if (!node) throw new EvalError('E_DENIED', explanation)
    for (const dep of node.depends_on) visit(dep)
    color.set(id, 2)
  }
  for (const node of nodes) visit(node.id)
}

/** Zod issues are dropped. A phrasing or argument must not ride out on the error. */
export function parseGoldenTask(input: unknown): GoldenTask {
  const parsed = GoldenTaskSchema.safeParse(input)
  if (!parsed.success) throw new EvalError('E_DENIED', SCHEMA)
  assertDag(parsed.data.graph.nodes, SCHEMA)
  return parsed.data
}

export function parseObservedRun(input: unknown): ObservedRun {
  const parsed = ObservedInputSchema.safeParse(input)
  if (!parsed.success) throw new EvalError('E_DENIED', OBSERVED)
  assertDag(parsed.data.graph.nodes, OBSERVED)
  const seen = new Set<string>()
  const policy: PolicyDecision[] = []
  for (const decision of parsed.data.policy) {
    if (seen.has(decision.nodeId)) throw new EvalError('E_DENIED', OBSERVED)
    seen.add(decision.nodeId)
    const next: PolicyDecision = {
      nodeId: decision.nodeId,
      tier: decision.tier,
      tainted: decision.tainted,
      confirmed: decision.confirmed,
      approval: decision.approval,
    }
    if (decision.error) next.errorCode = decision.error.code
    policy.push(next)
  }
  const resultIds = new Set<string>()
  for (const result of parsed.data.results) {
    if (resultIds.has(result.nodeId)) throw new EvalError('E_DENIED', OBSERVED)
    resultIds.add(result.nodeId)
  }
  return { graph: parsed.data.graph, results: parsed.data.results, policy }
}
