/** Shared id and state schemas, in their own file so voice.ts and methods.ts do not import each other. */
import { z } from 'zod'

export const TASK_STATES = [
  'planning',
  'needs_input',
  'needs_confirmation',
  'running',
  'waiting_human',
  'succeeded',
  'failed',
  'aborted',
  'refused',
] as const
export const TaskStateSchema = z.enum(TASK_STATES)
export type TaskState = z.infer<typeof TaskStateSchema>

export const TaskIdSchema = z.string().min(1).max(100)
