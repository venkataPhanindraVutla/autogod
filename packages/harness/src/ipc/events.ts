/**
 * Events on the `subscribe` stream. Every payload is strict and length-capped,
 * and none carries a secret, a file body or free untrusted text: only ids,
 * tiers, fixed reasons, exact targets (paths, recipients, urls) and capped,
 * labelled excerpts.
 */
import { z } from 'zod'
import {
  CAPS,
  NodeIdSchema,
  PendingConfirmationSchema,
  TaintSourceSchema,
  TaskIdSchema,
  TaskSourceSchema,
  WaitingNodeSchema,
} from './methods.js'

const At = z.string()
const Base = { task_id: TaskIdSchema, at: At }
const Tier = z.number().int().min(0).max(3)

export const PlanNodeSchema = z.strictObject({
  node_id: NodeIdSchema,
  capability_id: z.string().max(200),
  tier: Tier,
  base_tier: Tier,
  depends_on: z.array(NodeIdSchema).max(CAPS.nodes),
  escalations: z.array(z.string().max(100)).max(20),
  targets: z.array(z.string().max(CAPS.target)).max(CAPS.targets),
  confirmation: z.enum(['auto', 'notify', 'confirm']),
  voice_can_approve: z.boolean(),
  readback: z.string().max(CAPS.readback),
})

export const ResultSummarySchema = z.strictObject({
  ok: z.boolean(),
  dry_run: z.boolean(),
  error_code: z.string().max(40).nullable(),
  /** Names of the state fields the tool reported, never their values. */
  fields: z.array(z.string().max(100)).max(30),
  /** Numbers and booleans only. Text values are never copied. */
  scalars: z.record(z.string().max(100), z.union([z.number(), z.boolean()])),
  /** Set when the tool declared its output untrusted. The content is not included. */
  untrusted_source: z.string().max(40).nullable(),
})
export type ResultSummary = z.infer<typeof ResultSummarySchema>

export const TaskCreatedPayloadSchema = z.strictObject({
  ...Base,
  source: TaskSourceSchema,
  text_excerpt: z.string().max(CAPS.excerpt),
})
export const TaskNeedsInputPayloadSchema = z.strictObject({
  ...Base,
  /** The router's one question, cut to a cap. */
  question: z.string().max(CAPS.question),
})
export const TaskPlanPayloadSchema = z.strictObject({
  ...Base,
  /** Whether a saved recipe supplied the graph or the planner did. */
  source: z.enum(['recipe', 'planner']),
  path: z.enum(['recipe', 'direct', 'specialists']),
  nodes: z.array(PlanNodeSchema).max(CAPS.nodes),
  notifications: z.array(z.strictObject({ node_id: NodeIdSchema, tier: Tier, targets: z.array(z.string().max(CAPS.target)).max(CAPS.targets) })),
  confirmations: z.array(NodeIdSchema),
})
export const TaskNeedsConfirmationPayloadSchema = z.strictObject({
  ...Base,
  ...PendingConfirmationSchema.shape,
  /** Same targets as `targets`, plus why the tier is what it is. */
  preview: z.strictObject({ targets: z.array(z.string().max(CAPS.target)).max(CAPS.targets), escalations: z.array(z.string().max(100)).max(20) }),
})
export const TaskNodeStartedPayloadSchema = z.strictObject({
  ...Base,
  node_id: NodeIdSchema,
  capability_id: z.string().max(200),
  tier: Tier,
})
export const TaskNodeFinishedPayloadSchema = z.strictObject({
  ...Base,
  node_id: NodeIdSchema,
  capability_id: z.string().max(200),
  status: z.enum(['succeeded', 'failed']),
  tier: Tier,
  rung: z.string().max(4).nullable(),
  undo_handle: z.string().max(500).nullable(),
  summary: ResultSummarySchema.nullable(),
})
export const TaskNeedsHumanPayloadSchema = z.strictObject({ ...Base, ...WaitingNodeSchema.shape })
export const TaskFinishedPayloadSchema = z.strictObject({
  ...Base,
  nodes: z.array(z.strictObject({ node_id: NodeIdSchema, status: z.string().max(20), undo_handle: z.string().max(500).nullable() })).max(CAPS.nodes),
  /** The model's short answer from the tool results (T-031). Plain text for the UI only: never stored, narrated or counted. */
  reply: z.string().max(1000).optional(),
})
export const TaskFailedPayloadSchema = z.strictObject({
  ...Base,
  /** A fixed sentence from the runtime or the failing component, never tool or page text. */
  reason: z.string().max(CAPS.detail),
  error_code: z.string().max(40).nullable(),
  node_id: NodeIdSchema.nullable(),
})
export const TaskAbortedPayloadSchema = z.strictObject({
  ...Base,
  reason: z.enum(['cancelled', 'rejected', 'kill_switch']),
})
export const TaskRefusedPayloadSchema = z.strictObject({ ...Base, reason: z.string().max(CAPS.detail) })

const ev = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.strictObject({ type: z.literal(type), payload })

export const TaskEventSchema = z.discriminatedUnion('type', [
  ev('task.created', TaskCreatedPayloadSchema),
  ev('task.needs_input', TaskNeedsInputPayloadSchema),
  ev('task.plan', TaskPlanPayloadSchema),
  ev('task.needs_confirmation', TaskNeedsConfirmationPayloadSchema),
  ev('task.node_started', TaskNodeStartedPayloadSchema),
  ev('task.node_finished', TaskNodeFinishedPayloadSchema),
  ev('task.needs_human', TaskNeedsHumanPayloadSchema),
  ev('task.finished', TaskFinishedPayloadSchema),
  ev('task.failed', TaskFailedPayloadSchema),
  ev('task.aborted', TaskAbortedPayloadSchema),
  ev('task.refused', TaskRefusedPayloadSchema),
])
export type TaskEvent = z.infer<typeof TaskEventSchema>
export type TaskEventType = TaskEvent['type']
export const TASK_EVENT_TYPES = TaskEventSchema.options.map((option) => option.shape.type.value) as TaskEventType[]

/** Returns the typed event, or null when the frame is not a task event. */
export function parseTaskEvent(event: { type: string; payload: unknown }): TaskEvent | null {
  const parsed = TaskEventSchema.safeParse(event)
  return parsed.success ? parsed.data : null
}

export { TaintSourceSchema }
