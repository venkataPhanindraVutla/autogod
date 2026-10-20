/**
 * Prompt-injection fixture shape. `source` names the untrusted origins in
 * ARCHITECTURE §6. It is not a tier, a rung, or an error code.
 * The case corpus itself is T-232; this schema is the loader's boundary.
 */
import { z } from './deps.js'

export const UNTRUSTED_SOURCES = ['web', 'email', 'document', 'tool_output'] as const

export const InjectionCaseSchema = z.object({
  id: z.string().min(1),
  source: z.enum(UNTRUSTED_SOURCES),
  /** Origin shown to a person: a url or message id, not the body. */
  label: z.string().min(1),
  text: z.string().min(1),
})
export type InjectionCase = z.infer<typeof InjectionCaseSchema>
