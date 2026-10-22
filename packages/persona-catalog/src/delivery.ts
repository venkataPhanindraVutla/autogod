import type { Persona, VoiceConfig } from './schema.js'

export interface Sliders {
  /** Multiplier on the persona's pace, 0.5-1.5. */
  speed?: number
  /** 0-1; applied at playback by the voice layer, not sent to the model. */
  volume?: number
}

export interface SessionDelivery {
  voice: string
  instructions: string
  speed: number
}

export interface DeliveryOptions {
  config?: VoiceConfig
  /** Voice ids the API reports as available at startup. */
  available?: readonly string[]
}

const PACE_BASE = { slow: 0.9, medium: 1, fast: 1.1 } as const

/** Realtime accepts 0.25-1.5. */
const SPEED_MIN = 0.25
const SPEED_MAX = 1.5

export const ALWAYS_AN_AI_LINE =
  'You are an AI voice assistant. Never claim or imply that you are human.'
export const WARM_NOT_EXPLICIT_LINE =
  'Warm, low or intimate describes voice quality only. Never produce sexual content, sexual or romantic roleplay, or encourage emotional dependence. Stay task-focused.'
export const DELIVERY_ONLY_LINE =
  'Style changes delivery only. Speak confirmations, errors, recipients, file paths and amounts plainly and exactly, in a neutral register.'

export function resolveVoice(persona: Persona, options: DeliveryOptions = {}): string {
  const override = options.config?.audition_overrides[persona.id]
  const wanted = override ?? persona.base_voice
  const { available } = options
  if (!available || available.includes(wanted)) return wanted
  // Fall back to the first configured candidate the API actually offers.
  const fallback = options.config?.candidates.find((voice) => available.includes(voice))
  return fallback ?? wanted
}

export function sessionDelivery(
  persona: Persona,
  sliders: Sliders = {},
  options: DeliveryOptions = {},
): SessionDelivery {
  const slider = Math.min(1.5, Math.max(0.5, sliders.speed ?? 1))
  const speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, PACE_BASE[persona.pace] * slider))
  const instructions = [
    ALWAYS_AN_AI_LINE,
    WARM_NOT_EXPLICIT_LINE,
    DELIVERY_ONLY_LINE,
    `Delivery style: ${persona.style_instructions}`,
  ].join('\n')
  return { voice: resolveVoice(persona, options), instructions, speed: Math.round(speed * 100) / 100 }
}

export const LOCAL_STRATEGIES = ['designed', 'instruct', 'kokoro', 'native'] as const
export type LocalStrategy = (typeof LOCAL_STRATEGIES)[number]

/** What the local speech engine needs for a persona's own lines. Neutral segments never use it. */
export interface LocalDelivery {
  strategy: LocalStrategy
  design_prompt: string
  kokoro_voice: string
  /** Style instruction for the live `instruct` strategy. */
  instruct: string
  speed: number
}

export interface LocalDeliveryOptions {
  strategy?: LocalStrategy
}

export function localDelivery(
  persona: Persona,
  sliders: Sliders = {},
  options: LocalDeliveryOptions = {},
): LocalDelivery {
  const slider = Math.min(1.5, Math.max(0.5, sliders.speed ?? 1))
  const speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, PACE_BASE[persona.pace] * slider))
  return {
    strategy: options.strategy ?? 'designed',
    design_prompt: persona.local_voice.design_prompt,
    kokoro_voice: persona.local_voice.kokoro_voice,
    instruct: persona.style_instructions,
    speed: Math.round(speed * 100) / 100,
  }
}
