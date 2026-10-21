/**
 * Handoffs are data, not a log line. The trace records who received the turn.
 * It does not record the intent, tool arguments, or catalog text.
 */
import { z } from 'zod'
import { SpecialistIdSchema } from './specialists.js'

export const HandoffSchema = z.strictObject({
  from: z.literal('manager'),
  to: SpecialistIdSchema,
  index: z.number().int().nonnegative(),
})
export type Handoff = z.infer<typeof HandoffSchema>

/**
 * A focused call is agents-as-tools (ARCHITECTURE §4.2). It is not a handoff:
 * the manager keeps the turn and only borrows that specialist's tool list.
 */
export const FocusedCallSchema = z.strictObject({
  from: z.literal('manager'),
  to: SpecialistIdSchema,
})
export type FocusedCall = z.infer<typeof FocusedCallSchema>

export const AgentTraceSchema = z.strictObject({
  handoffs: z.array(HandoffSchema),
  focused: z.array(FocusedCallSchema),
})
export type AgentTrace = z.infer<typeof AgentTraceSchema>

export function emptyTrace(): AgentTrace {
  return { handoffs: [], focused: [] }
}
