/**
 * The task API every front end calls (shell, voice, triggers). Schemas live
 * here, not in `runtime/`, because apps may import only `packages/harness/src/ipc`.
 * They depend on zod alone so an app bundle does not pull the harness in.
 *
 * Persona is not a field anywhere: every object is strict, so a `persona` key
 * is an invalid-params error instead of an ignored one (AGENTS.md rule 7).
 */
import { z } from 'zod'
import {
  VoiceCloseParamsSchema,
  VoiceCloseResultSchema,
  VoiceLocalConfigParamsSchema,
  VoiceLocalConfigResultSchema,
  VoiceTurnParamsSchema,
  VoiceTurnResultSchema,
  VoiceSessionParamsSchema,
  VoiceSessionResultSchema,
  VoiceToolCallParamsSchema,
  VoiceToolCallResultSchema,
} from './voice.js'
import { TASK_STATES, TaskIdSchema, TaskStateSchema } from './task-base.js'
import type { TaskState } from './task-base.js'

export { TASK_STATES, TaskIdSchema, TaskStateSchema }
export type { TaskState }
import { AUDIT_METHODS } from './audit.js'
import { SETTINGS_METHODS } from './settings.js'
import { TRIGGER_METHODS } from './triggers.js'

export const TASK_SOURCES = ['text', 'voice', 'schedule', 'event'] as const
export const TaskSourceSchema = z.enum(TASK_SOURCES)
export type TaskSource = z.infer<typeof TaskSourceSchema>

export const TERMINAL_TASK_STATES: readonly TaskState[] = ['succeeded', 'failed', 'aborted', 'refused']

/** Length caps. Anything longer is cut by the runtime before it reaches an event. */
export const CAPS = {
  text: 8000,
  excerpt: 200,
  question: 300,
  target: 300,
  targets: 20,
  readback: 2000,
  label: 200,
  detail: 300,
  nodes: 200,
} as const

export const NodeIdSchema = z.string().min(1).max(200)

const ContextSchema = z
  .record(z.string().min(1).max(64), z.union([z.string().max(500), z.number(), z.boolean()]))
  .refine((value) => Object.keys(value).length <= 20, 'context has too many keys')
  .refine((value) => Object.keys(value).every((key) => !/persona/i.test(key)), 'persona is not an input')

/**
 * Untrusted text that came with the request (an email subject, a file name, a
 * calendar title). It is tagged with its source in the taint tracker before
 * planning and never becomes part of the request text, so the T-016 gate holds
 * any tier 2 or 3 argument derived from it. Only these sources: the user's own
 * input is never tagged, and web pages and chats arrive as tool output.
 */
export const UntrustedContextSchema = z.strictObject({
  source: z.enum(['email', 'document', 'tool_output']),
  /** Where it came from (a message id, a path, an event id), shown on the confirm sheet. Not the body. */
  label: z.string().trim().min(1).max(CAPS.label),
  text: z.string().min(1).max(2000),
})
export type UntrustedContext = z.infer<typeof UntrustedContextSchema>

export const TaskSubmitParamsSchema = z.strictObject({
  text: z.string().trim().min(1).max(CAPS.text),
  source: TaskSourceSchema,
  context: ContextSchema.optional(),
  untrusted: z.array(UntrustedContextSchema).max(20).optional(),
})
export type TaskSubmitParams = z.infer<typeof TaskSubmitParamsSchema>

export const TaskAnswerParamsSchema = z.strictObject({
  task_id: TaskIdSchema,
  text: z.string().trim().min(1).max(CAPS.text),
})

/** ADR-0013: a note the user adds while a task runs. The next follow-up round plans with it. */
export const TaskSteerParamsSchema = z.strictObject({
  task_id: TaskIdSchema,
  text: z.string().trim().min(1).max(CAPS.text),
})

export const APPROVAL_METHODS = ['click', 'key', 'voice'] as const
export const ApprovalMethodSchema = z.enum(APPROVAL_METHODS)

export const TaskConfirmParamsSchema = z.strictObject({
  task_id: TaskIdSchema,
  node_ids: z
    .array(NodeIdSchema)
    .min(1)
    .max(CAPS.nodes)
    .refine((ids) => new Set(ids).size === ids.length, 'node ids repeat'),
  method: ApprovalMethodSchema,
  /** The ids from `task.needs_confirmation.taint_sources`. Required whenever the confirmation named any. */
  taint_ids: z.array(z.string().min(1).max(200)).max(100).optional(),
  /**
   * Voice only. The exact `readback` string from the event, which the user
   * heard. For several nodes: their read-backs in ascending node-id order,
   * joined with a single newline.
   */
  readback: z.string().max(CAPS.readback * 4).optional(),
})
export type TaskConfirmParams = z.infer<typeof TaskConfirmParamsSchema>

export const TaskRejectParamsSchema = z.strictObject({ task_id: TaskIdSchema })
export const TaskResumeHumanParamsSchema = z.strictObject({ task_id: TaskIdSchema, node_id: NodeIdSchema })
export const TaskCancelParamsSchema = z.strictObject({ task_id: TaskIdSchema })
export const TaskStatusParamsSchema = z.strictObject({ task_id: TaskIdSchema })
/** Saving a recipe is a deliberate act: the method is checked in the runtime so a voice attempt is E_DENIED, not just malformed. */
export const TaskSaveRecipeParamsSchema = z.strictObject({
  task_id: TaskIdSchema,
  name: z.string().trim().min(1).max(100),
  method: ApprovalMethodSchema,
})
export const TaskSaveRecipeResultSchema = z.strictObject({
  task_id: TaskIdSchema,
  recipe: z.strictObject({ id: z.string().max(200), name: z.string().max(100), version: z.number().int() }),
})
export const TaskListParamsSchema = z.strictObject({ limit: z.number().int().min(1).max(200).default(50) })

export const TaintSourceSchema = z.strictObject({
  id: z.string().min(1).max(200),
  source: z.enum(['email', 'chat', 'web_page', 'document', 'tool_output']),
  label: z.string().max(CAPS.label),
})
export type TaintSourceView = z.infer<typeof TaintSourceSchema>

export const PendingConfirmationSchema = z.strictObject({
  node_id: NodeIdSchema,
  capability_id: z.string().max(200),
  tier: z.number().int().min(0).max(3),
  targets: z.array(z.string().max(CAPS.target)).max(CAPS.targets),
  readback: z.string().max(CAPS.readback),
  voice_can_approve: z.boolean(),
  taint_sources: z.array(TaintSourceSchema).max(100),
})
export type PendingConfirmationView = z.infer<typeof PendingConfirmationSchema>

export const WaitingNodeSchema = z.strictObject({
  node_id: NodeIdSchema,
  reason: z.enum(['otp', 'captcha', 'hardware_key', 'login', 'other']),
  detail: z.string().max(CAPS.detail),
})

export const NodeStatusSchema = z.strictObject({
  node_id: NodeIdSchema,
  capability_id: z.string().max(200),
  status: z.enum(['succeeded', 'failed', 'waiting_human', 'not_run']),
  tier: z.number().int().min(0).max(3),
  undo_handle: z.string().max(500).nullable(),
})

export const TaskSummarySchema = z.strictObject({
  task_id: TaskIdSchema,
  state: TaskStateSchema,
  source: TaskSourceSchema,
  /** The user's request, cut to a labelled excerpt. */
  text_excerpt: z.string().max(CAPS.excerpt),
  created_at: z.string(),
  updated_at: z.string(),
})
export type TaskSummary = z.infer<typeof TaskSummarySchema>

export const TaskStatusResultSchema = TaskSummarySchema.extend({
  question: z.string().max(CAPS.question).nullable(),
  reason: z.string().max(CAPS.detail).nullable(),
  confirmations: z.array(PendingConfirmationSchema),
  waiting: z.array(WaitingNodeSchema),
  nodes: z.array(NodeStatusSchema).max(CAPS.nodes),
})
export type TaskStatusResult = z.infer<typeof TaskStatusResultSchema>

export const TaskAckSchema = z.strictObject({ task_id: TaskIdSchema, state: TaskStateSchema })
export type TaskAck = z.infer<typeof TaskAckSchema>

export const TaskSubmitResultSchema = z.strictObject({ task_id: TaskIdSchema })
export const TaskListResultSchema = z.strictObject({ tasks: z.array(TaskSummarySchema) })

export const IPC_METHODS = {
  'task.submit': { params: TaskSubmitParamsSchema, result: TaskSubmitResultSchema },
  'task.answer': { params: TaskAnswerParamsSchema, result: TaskAckSchema },
  'task.steer': { params: TaskSteerParamsSchema, result: TaskAckSchema },
  'task.confirm': { params: TaskConfirmParamsSchema, result: TaskAckSchema },
  'task.reject': { params: TaskRejectParamsSchema, result: TaskAckSchema },
  'task.resume_human': { params: TaskResumeHumanParamsSchema, result: TaskAckSchema },
  'task.cancel': { params: TaskCancelParamsSchema, result: TaskAckSchema },
  'task.save_recipe': { params: TaskSaveRecipeParamsSchema, result: TaskSaveRecipeResultSchema },
  'task.status': { params: TaskStatusParamsSchema, result: TaskStatusResultSchema },
  'task.list': { params: TaskListParamsSchema, result: TaskListResultSchema },
  'voice.session': { params: VoiceSessionParamsSchema, result: VoiceSessionResultSchema },
  'voice.tool_call': { params: VoiceToolCallParamsSchema, result: VoiceToolCallResultSchema },
  'voice.local_config': { params: VoiceLocalConfigParamsSchema, result: VoiceLocalConfigResultSchema },
  'voice.turn': { params: VoiceTurnParamsSchema, result: VoiceTurnResultSchema },
  'voice.close': { params: VoiceCloseParamsSchema, result: VoiceCloseResultSchema },
  ...SETTINGS_METHODS,
  ...AUDIT_METHODS,
  ...TRIGGER_METHODS,
} as const

export type IpcMethodName = keyof typeof IPC_METHODS
export type IpcParams<M extends IpcMethodName> = z.input<(typeof IPC_METHODS)[M]['params']>
export type IpcResult<M extends IpcMethodName> = z.infer<(typeof IPC_METHODS)[M]['result']>

/** Handler signatures the daemon registers. Params arrive validated; results are validated again on the way out. */
export type IpcHandlers = {
  [M in IpcMethodName]?: (params: z.infer<(typeof IPC_METHODS)[M]['params']>) => Promise<IpcResult<M>> | IpcResult<M>
}

export function isIpcMethod(name: string): name is IpcMethodName {
  return Object.hasOwn(IPC_METHODS, name)
}
