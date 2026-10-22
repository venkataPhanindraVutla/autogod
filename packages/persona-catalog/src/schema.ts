import { z } from 'zod'
import { MAX_DESIGN_PROMPT_LENGTH, validateDesignPrompt } from './validator.js'

export const PERSONA_IDS = [
  'velvet',
  'bold',
  'soft',
  'cute',
  'professional',
  'playful',
  'coach',
  'concierge',
  'whisper',
  'custom',
] as const
export type PersonaId = (typeof PERSONA_IDS)[number]

export const PersonaSchema = z.object({
  id: z.enum(PERSONA_IDS),
  label: z.string().min(1),
  /** A voice id from the candidate list; audition overrides may replace it at runtime. */
  base_voice: z.string().min(1),
  style_instructions: z.string().min(1),
  pace: z.enum(['slow', 'medium', 'fast']),
  energy: z.enum(['very_low', 'low', 'medium', 'high']),
  text_style: z.object({
    tone: z.string().min(1),
    brevity: z.enum(['brief', 'normal', 'detailed']),
    emoji: z.enum(['none', 'rare', 'some']),
  }),
  contexts: z.array(z.enum(['night', 'focus', 'meeting', 'casual'])),
  /** Local voice (ADR-0009): data, not code. A design prompt describes a synthetic adult female voice. */
  local_voice: z.object({
    design_prompt: z
      .string()
      .min(1)
      .max(MAX_DESIGN_PROMPT_LENGTH)
      .refine((text) => validateDesignPrompt(text).ok, 'design prompt breaks a voice rule'),
    kokoro_voice: z.string().min(1).max(60),
  }),
  /** Always true: tier-3 text and errors are spoken neutrally (safety rule 7). */
  neutral_for_confirmations: z.literal(true),
})
export type Persona = z.infer<typeof PersonaSchema>

export const VoiceConfigSchema = z.object({
  /** Candidate base voices, configuration data. Code never names one. */
  candidates: z.array(z.string().min(1)).min(1),
  /** Persona id to voice id, set by audition. */
  audition_overrides: z.record(z.string(), z.string().min(1)).default({}),
})
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>

export class PersonaCatalogError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PersonaCatalogError'
  }
}

/** Throws a PersonaCatalogError that names every failing field. */
export function parsePersona(raw: unknown): Persona {
  const result = PersonaSchema.safeParse(raw)
  if (result.success) return result.data
  const fields = result.error.issues.map((issue) => issue.path.join('.') || '(root)')
  throw new PersonaCatalogError(`persona is invalid: ${[...new Set(fields)].join(', ')}`)
}

export function parseVoiceConfig(raw: unknown): VoiceConfig {
  const result = VoiceConfigSchema.safeParse(raw)
  if (result.success) return result.data
  const fields = result.error.issues.map((issue) => issue.path.join('.') || '(root)')
  throw new PersonaCatalogError(`voice config is invalid: ${[...new Set(fields)].join(', ')}`)
}
