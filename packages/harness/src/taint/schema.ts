/**
 * Sources named in ARCHITECTURE §6. User-authored input is not tagged.
 * These are not tiers, rungs, or error codes.
 */
import { z } from 'zod'

export const UntrustedSourceSchema = z.enum(['web', 'email', 'document', 'tool_output', 'chat'])
export type UntrustedSource = z.infer<typeof UntrustedSourceSchema>

export const TagInputSchema = z.object({
  source: UntrustedSourceSchema,
  /** Origin shown on the confirm sheet: a url or message id, not the body. */
  label: z.string().min(1),
  text: z.string().min(1),
})
export type TagInput = z.infer<typeof TagInputSchema>

export const ProvenanceSchema = z.object({
  path: z.string().min(1),
  taintId: z.string().min(1),
})
export type Provenance = z.infer<typeof ProvenanceSchema>

/**
 * Confirmation is a separate user action. It is never read out of tainted text.
 * Tier 3 accepts only click or key; voice is rejected later by the tracker.
 */
export const ConfirmationSchema = z.object({
  taintIds: z.array(z.string().min(1)).min(1),
  approver: z.enum(['click', 'key', 'voice']),
})
export type TaintConfirmation = z.infer<typeof ConfirmationSchema>

export interface Tagged {
  id: string
  source: UntrustedSource
  label: string
  text: string
  tainted: true
}
