/**
 * Realtime session config: persona delivery, instructions, entity glossary and
 * the three tools. The model name comes from the gateway alias; the persona is
 * input to delivery only and never reaches policy, runtime or the executor.
 */
import {
  resolvePersona,
  sessionDelivery,
  type PersonaCatalog,
  type PersonaId,
  type PersonaPrefs,
  type ResolvedPersona,
  type SessionDelivery,
} from '@omnis/persona-catalog'
import { ALWAYS_AN_AI_LINE, PERSONA_IDS, type Persona } from '@omnis/persona-catalog'
import type { ModelGateway } from '../gateway/index.js'
import type { VoicePersonaContext } from '../ipc/index.js'
import { VOICE_TOOLS } from './tools.js'

export const GLOSSARY_MAX_ENTRIES = 200
export const GLOSSARY_MAX_ENTRY_LENGTH = 60

export const FRONT_OF_HOUSE = [
  'You are the voice front-of-house for Omnis, a local assistant on the user\'s laptop. You do not do the work yourself.',
  'You have exactly three tools: delegate(task_text), status(task_id), cancel(task_id). Delegate every request that needs the computer; chat only for small talk.',
  'Narrate briefly: at most one short sentence per milestone, and stay silent for routine steps.',
  'When the harness gives you a confirmation read-back, say it word for word, then wait for the user to answer. Never approve anything yourself and never guess an answer.',
  'You cannot approve high-risk actions. If one needs approval, tell the user to use the confirm sheet on screen.',
  'If the user says stop or cancel, stop talking and call cancel.',
].join('\n')

export function cleanGlossary(entries: readonly string[]): string[] {
  const seen = new Set<string>()
  for (const raw of entries) {
    // One line, no control characters: a name must not smuggle instructions across lines.
    const entry = raw.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, GLOSSARY_MAX_ENTRY_LENGTH)
    if (entry.length > 0) seen.add(entry)
    if (seen.size >= GLOSSARY_MAX_ENTRIES) break
  }
  return [...seen]
}

export interface ResolvedDelivery {
  delivery: SessionDelivery
  mode: 'voice' | 'whisper' | 'silent' | 'text_only'
  volume: number
}

/** The persona and delivery mode for a context, shared by the Realtime and local paths. */
export function resolveContext(catalog: PersonaCatalog, context: VoicePersonaContext): ResolvedPersona {
  const prefs: PersonaPrefs = {
    ...(context.persona_id && (PERSONA_IDS as readonly string[]).includes(context.persona_id)
      ? { personaId: context.persona_id as PersonaId }
      : {}),
    ...(context.custom_style !== undefined ? { customStyle: context.custom_style } : {}),
    ...(context.keep_professional !== undefined ? { keepProfessional: context.keep_professional } : {}),
    ...(context.nearby_behavior !== undefined ? { nearbyBehavior: context.nearby_behavior } : {}),
  }
  return resolvePersona(catalog, prefs, {
    profile: context.profile,
    screenSharing: context.screen_sharing,
    activeCall: context.active_call,
    peopleNearby: context.people_nearby,
    meetingAppActive: context.meeting_app_active,
    headphones: context.headphones,
    hour: context.hour,
  })
}

export function resolveDelivery(
  catalog: PersonaCatalog,
  context: VoicePersonaContext,
  available?: readonly string[],
): ResolvedDelivery {
  const resolved = resolveContext(catalog, context)
  const delivery = sessionDelivery(resolved.persona, { speed: context.speed }, { available })
  return { delivery, mode: resolved.mode, volume: 1 }
}

export function buildInstructions(delivery: SessionDelivery, glossary: readonly string[], openTaskIds: readonly string[] = []): string {
  const parts = [FRONT_OF_HOUSE, delivery.instructions]
  if (glossary.length > 0) parts.push(`Names you may hear (spell them as written): ${glossary.join('; ')}`)
  if (openTaskIds.length > 0) parts.push(`Tasks already running from before: ${openTaskIds.join(', ')}. Use status or cancel with these ids.`)
  return parts.join('\n\n')
}

export function buildSessionConfig(options: {
  gateway: ModelGateway
  delivery: SessionDelivery
  glossary: readonly string[]
  openTaskIds?: readonly string[]
}): Record<string, unknown> {
  const { gateway, delivery } = options
  return {
    type: 'realtime',
    instructions: buildInstructions(delivery, options.glossary, options.openTaskIds),
    output_modalities: ['audio'],
    reasoning: { effort: gateway.realtimeConfig().reasoningEffort },
    audio: {
      input: {
        // Local transcript lets the UI hear "stop" and a spoken "yes" without a fourth tool.
        transcription: { model: gateway.resolve('transcribe') },
        turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true },
      },
      output: { voice: delivery.voice, speed: delivery.speed },
    },
    tools: VOICE_TOOLS,
    tool_choice: 'auto',
  }
}

/** Text-mode front-of-house prompt (ADR-0009): the same rules as the Realtime one, plus the persona's text style and the reply protocol. */
export function buildTurnInstructions(
  persona: Persona,
  glossary: readonly string[],
  openTaskIds: readonly string[] = [],
): string {
  const { tone, brevity, emoji } = persona.text_style
  const parts = [
    FRONT_OF_HOUSE,
    'Your reply is spoken aloud by a separate voice. In this mode the system speaks confirmation read-backs and task updates itself, so do not repeat them. Reply in plain sentences with no markdown or lists.',
    `Text style: ${tone}; ${brevity} replies; emoji ${emoji === 'none' ? 'never' : emoji}. Style changes wording only, never what you do or what you say about risk.`,
    ALWAYS_AN_AI_LINE,
  ]
  if (glossary.length > 0) parts.push(`Names you may hear (spell them as written): ${glossary.join('; ')}`)
  if (openTaskIds.length > 0) parts.push(`Tasks already running from before: ${openTaskIds.join(', ')}. Use status or cancel with these ids.`)
  return parts.join('\n\n')
}
