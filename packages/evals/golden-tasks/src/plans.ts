/**
 * Phase-4 platform plans (T-406).
 *
 * A golden task fixes the use case, the capability graph and the tiers. Its phase-1 arguments are
 * illustrative (macOS-flavoured, never sent to a tool). A plan gives, per platform, the arguments
 * the real tool accepts for that graph, plus what a correct run must show. The Linux plan is run
 * end to end through the daemon in the container; the Windows plan is checked against the tool
 * code and the adapter tests, and stays "pending live Windows run".
 *
 * Placeholders in strings: `{{work}}` (a per-task folder), `{{bin}}` (the folder of stand-in CLIs
 * on the container's PATH), `{{port}}`, `{{url}}` (set by the task's setup).
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { z } from './deps.js'
import { ErrorCodeSchema } from './deps.js'
import { EvalError } from './errors.js'
import type { GoldenTask, Platform } from './schema.js'

/** A result check. `field` is a dotted path into the tool result (`ok`, `after.count`, `error.code`). */
export const PlanCheckSchema = z.union([
  z.strictObject({
    field: z.string().min(1),
    equals: z.unknown().optional(),
    matches: z.string().min(1).optional(),
    gte: z.number().optional(),
    includes: z.unknown().optional(),
  }),
  z.strictObject({
    file: z.string().min(1),
    exists: z.boolean().optional(),
    contains: z.string().optional(),
  }),
])
export type PlanCheck = z.infer<typeof PlanCheckSchema>

export const PlanNodeSchema = z.strictObject({
  args: z.record(z.string(), z.unknown()).optional(),
  /** `ok` (default), the contract error code the tool must answer with on this platform, or `not_run` for a node whose dependency failed. */
  expect: z.union([z.literal('ok'), z.literal('not_run'), ErrorCodeSchema]).optional(),
  /** The tier the runtime must assign on this platform when it differs from the golden task's (for example apt through pkexec is tier 3). */
  tier: z.number().int().min(0).max(3).optional(),
  /**
   * A known gap: a grade-A task whose tool cannot do this yet. The run expects the failure named by `expect`,
   * and the report lists the task as a gap with this text, never as a pass. If the tool starts to work, the
   * run fails until the plan is updated.
   */
  gap: z.string().min(1).optional(),
  /** The explanation of an expected error must match this regular expression. */
  explanation_matches: z.string().min(1).optional(),
  checks: z.array(PlanCheckSchema).optional(),
})
export type PlanNode = z.infer<typeof PlanNodeSchema>

const NodesSchema = z.record(z.string().min(1), PlanNodeSchema)

export const PlatformPlanSchema = z.strictObject({
  nodes: NodesSchema.optional(),
  /** Windows plans only. Nothing here has been run on Windows. */
  status: z.literal('pending_live_run').optional(),
  note: z.string().min(1).optional(),
})
export type PlatformPlan = z.infer<typeof PlatformPlanSchema>

export const PlanFileSchema = z.strictObject({
  task: z.string().min(1),
  /** Shared by every platform; a platform section replaces a node's fields one by one. */
  nodes: NodesSchema,
  linux: PlatformPlanSchema.optional(),
  win32: PlatformPlanSchema.optional(),
})
export type PlanFile = z.infer<typeof PlanFileSchema>

export interface ResolvedPlanNode {
  args: Record<string, unknown>
  expect: 'ok' | 'not_run' | z.infer<typeof ErrorCodeSchema>
  tier?: number
  gap?: string
  explanationMatches?: string
  checks: PlanCheck[]
}

export interface ResolvedPlan {
  task: string
  platform: Platform
  status?: 'pending_live_run'
  note?: string
  nodes: Map<string, ResolvedPlanNode>
}

export function parsePlanFile(input: unknown): PlanFile {
  const parsed = PlanFileSchema.safeParse(input)
  if (!parsed.success) throw new EvalError('E_DENIED', 'platform plan does not match the schema')
  return parsed.data
}

/** Every `*.json` in the directory. A bad file throws; it is not skipped. */
export function loadPlans(directory: string): readonly PlanFile[] {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
  const plans = names.map((name) => parsePlanFile(JSON.parse(readFileSync(path.join(directory, name), 'utf8')) as unknown))
  if (new Set(plans.map((plan) => plan.task)).size !== plans.length) throw new EvalError('E_DENIED', 'duplicate platform plan')
  return plans
}

/**
 * The plan for one platform: the shared node, with the platform section's fields laid over it.
 * Returns undefined when the file has no section for the platform. Every graph node needs an entry.
 */
export function resolvePlan(file: PlanFile, task: GoldenTask, platform: Exclude<Platform, 'darwin'>): ResolvedPlan | undefined {
  const section = file[platform]
  if (!section) return undefined
  const nodes = new Map<string, ResolvedPlanNode>()
  for (const node of task.graph.nodes) {
    const base = file.nodes[node.id]
    if (!base) throw new EvalError('E_DENIED', 'platform plan misses a graph node')
    const over = section.nodes?.[node.id]
    const merged: ResolvedPlanNode = {
      args: { ...(base.args ?? {}), ...(over?.args ?? {}) },
      expect: over?.expect ?? base.expect ?? 'ok',
      checks: over?.checks ?? base.checks ?? [],
    }
    const gap = over?.gap ?? base.gap
    if (gap !== undefined) merged.gap = gap
    const tier = over?.tier ?? base.tier
    if (tier !== undefined) merged.tier = tier
    const explanation = over?.explanation_matches ?? base.explanation_matches
    if (explanation !== undefined) merged.explanationMatches = explanation
    nodes.set(node.id, merged)
  }
  for (const id of Object.keys(file.nodes)) if (!nodes.has(id)) throw new EvalError('E_DENIED', 'platform plan names an unknown node')
  const plan: ResolvedPlan = { task: file.task, platform, nodes }
  if (section.status) plan.status = section.status
  if (section.note) plan.note = section.note
  return plan
}

/**
 * `{{name}}` replaced everywhere in a JSON value. A string that is exactly `{{#name}}` becomes the number
 * (a port, a pid). An unknown name throws, so a typo cannot reach a tool.
 */
export function substitute<T>(value: T, vars: Readonly<Record<string, string>>): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === 'string') {
      const numeric = /^\{\{#(\w+)\}\}$/.exec(item)
      if (numeric) {
        const found = Number(vars[numeric[1] ?? ''])
        if (!Number.isInteger(found)) throw new EvalError('E_DENIED', 'platform plan uses an unknown placeholder')
        return found
      }
      return item.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
        const found = vars[name]
        if (found === undefined) throw new EvalError('E_DENIED', 'platform plan uses an unknown placeholder')
        return found
      })
    }
    if (Array.isArray(item)) return item.map(walk)
    if (typeof item === 'object' && item !== null) return Object.fromEntries(Object.entries(item).map(([key, inner]) => [key, walk(inner)]))
    return item
  }
  return walk(value) as T
}
