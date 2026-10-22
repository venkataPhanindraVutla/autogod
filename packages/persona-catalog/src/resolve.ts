import { getPersona, type PersonaCatalog } from './catalog.js'
import type { Persona, PersonaId } from './schema.js'
import { validateCustomStyle, validateDesignPrompt } from './validator.js'

export type DeliveryMode = 'voice' | 'whisper' | 'text_only' | 'silent'

export interface PersonaPrefs {
  /** The user's chosen persona; omitted means time-of-day defaults apply. */
  personaId?: PersonaId
  /** One-line style for the `custom` persona; validated before use. */
  customStyle?: string
  /** "Keep it professional": forces `professional` everywhere. */
  keepProfessional?: boolean
  /** What to do when people are nearby. */
  nearbyBehavior?: 'whisper' | 'text_only'
}

export interface PersonaContext {
  profile?: 'work' | 'personal'
  screenSharing?: boolean
  activeCall?: boolean
  /** Explicit signal wins; otherwise derived from meetingAppActive and no headphones. */
  peopleNearby?: boolean
  meetingAppActive?: boolean
  headphones?: boolean
  /** Local hour, 0-23. */
  hour?: number
}

export interface ResolvedPersona {
  persona: Persona
  mode: DeliveryMode
}

/** Night 22:00-05:59 soft, evening 18:00-21:59 velvet, otherwise professional. */
export function timeOfDayDefault(hour: number): PersonaId {
  if (hour >= 22 || hour < 6) return 'soft'
  if (hour >= 18) return 'velvet'
  return 'professional'
}

export function resolvePersona(
  catalog: PersonaCatalog,
  prefs: PersonaPrefs,
  context: PersonaContext,
): ResolvedPersona {
  const professional = prefs.keepProfessional === true || context.profile === 'work'
  let id: PersonaId = professional
    ? 'professional'
    : (prefs.personaId ?? timeOfDayDefault(context.hour ?? 12))
  let persona = getPersona(catalog, id)

  if (id === 'custom') {
    const check = validateCustomStyle(prefs.customStyle ?? '')
    // An invalid or missing style never reaches the model; fall back to a safe persona.
    if (check.ok) {
      // Lower case keeps the design prompt free of name-like words; the style already passed its own rules.
      const prompt = validateDesignPrompt(`A synthetic adult female voice: ${check.style.toLowerCase().replace(/[.!]+$/, '')}.`)
      persona = {
        ...persona,
        style_instructions: check.style,
        ...(prompt.ok ? { local_voice: { ...persona.local_voice, design_prompt: prompt.prompt } } : {}),
      }
    }
    else {
      id = 'professional'
      persona = getPersona(catalog, id)
    }
  }

  // Call and screen share outrank everything, including "keep it professional".
  if (context.activeCall === true) return { persona, mode: 'silent' }
  if (context.screenSharing === true) return { persona, mode: 'text_only' }

  const nearby =
    context.peopleNearby ?? (context.meetingAppActive === true && context.headphones !== true)
  if (nearby) {
    if (prefs.nearbyBehavior === 'text_only') return { persona, mode: 'text_only' }
    return { persona: professional ? persona : getPersona(catalog, 'whisper'), mode: 'whisper' }
  }
  return { persona, mode: 'voice' }
}
