import { createHelperLink, eventName, type HelperLink } from './helperLink'
import { DEFAULT_LOCAL_SETTINGS } from './localClient'
import type { IpcCall, LocalConfig, LocalVoiceSettings, VoiceIo } from './types'

export const SETTINGS_KEY = 'omnis.voice.settings'
export const PREPARED_KEY = 'omnis.voice.prepared'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const NATIVE_VOICE_HINT =
  'Download a Premium or Enhanced voice in System Settings → Accessibility → Spoken Content for the best sound.'

/** The personas the audition and "Prepare voices" cover. Custom needs a style the user typed, so it is left out. */
export const AUDITION_PERSONAS = ['velvet', 'bold', 'soft', 'cute', 'professional', 'playful', 'coach', 'concierge', 'whisper'] as const

/** Three fixed lines per persona, then one neutral line in the native voice. */
export const AUDITION_LINES = [
  'Hello, this is how I will sound when I read your updates.',
  'I started that for you, and I will tell you when it is done.',
  'Anything that needs your approval, I will ask you about clearly.',
] as const
export const AUDITION_NEUTRAL_LINE = 'This is the system voice, used for confirmations, errors, names and amounts.'

/** Approximate download sizes, shown before the user consents to an install. */
export const MODEL_SIZES: ReadonlyArray<{ name: string; label: string; size: string }> = [
  { name: 'qwen3-tts-voicedesign-1.7b', label: 'Qwen3-TTS VoiceDesign 1.7B (designs persona voices once)', size: 'about 3.4 GB' },
  { name: 'qwen3-tts-base-0.6b', label: 'Qwen3-TTS Base 0.6B (speaks persona voices)', size: 'about 1.2 GB' },
  { name: 'kokoro-82m', label: 'Kokoro 82M (fast fallback voice)', size: 'about 0.3 GB' },
  { name: 'qwen3-tts-customvoice-1.7b', label: 'Qwen3-TTS CustomVoice 1.7B (optional, live style instructions; only if the bench shows it is fast enough)', size: 'about 3.4 GB' },
  { name: 'parakeet-tdt-0.6b-v3', label: 'Parakeet TDT 0.6B v3 (optional listening engine)', size: 'about 1.2 GB' },
]

export interface NativeVoice {
  id: string
  name: string
  language: string
  quality: string
}

export function describeVoice(voice: NativeVoice): string {
  return `${voice.name} (${voice.language}, ${voice.quality})`
}

export function loadSettings(storage: StorageLike | null): LocalVoiceSettings {
  try {
    const raw = storage?.getItem(SETTINGS_KEY)
    if (!raw) return { ...DEFAULT_LOCAL_SETTINGS }
    const value = JSON.parse(raw) as Partial<LocalVoiceSettings>
    return {
      mode: value.mode === 'realtime' ? 'realtime' : 'local',
      stt_engine: value.stt_engine === 'parakeet' ? 'parakeet' : 'apple',
      native_voice: typeof value.native_voice === 'string' ? value.native_voice.slice(0, 200) : '',
      strategy: value.strategy === 'instruct' || value.strategy === 'kokoro' || value.strategy === 'native' ? value.strategy : 'designed',
    }
  } catch {
    return { ...DEFAULT_LOCAL_SETTINGS }
  }
}

export function saveSettings(storage: StorageLike | null, settings: LocalVoiceSettings): void {
  try {
    storage?.setItem(SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    // Settings still apply for this session when storage is blocked.
  }
}

type Prepared = Record<string, { ref_voice: string; hash: string }>

function loadPrepared(storage: StorageLike | null): Prepared {
  try {
    const raw = storage?.getItem(PREPARED_KEY)
    return raw ? (JSON.parse(raw) as Prepared) : {}
  } catch {
    return {}
  }
}

export interface VoiceSettingsController {
  settings(): LocalVoiceSettings
  update(patch: Partial<LocalVoiceSettings>): LocalVoiceSettings
  subscribe(listener: () => void): () => void
  preparedVoice(personaId: string, hash: string): string | undefined
  nativeVoices(): Promise<NativeVoice[]>
  installModels(names: string[], onProgress?: (text: string) => void): Promise<void>
  prepareVoices(onProgress?: (done: number, total: number) => void): Promise<number>
  /** Three persona lines and one neutral line for one persona. Resolves when the helper reports it is done. */
  audition(personaId: string): Promise<void>
  auditionAll(onPersona?: (id: string) => void): Promise<void>
  dispose(): void
}

export function createVoiceSettingsController(options: { ipc: IpcCall; io: VoiceIo; storage: StorageLike | null }): VoiceSettingsController {
  const { ipc, storage } = options
  const link: HelperLink = createHelperLink(options.io)
  let current = loadSettings(storage)
  let prepared = loadPrepared(storage)
  const listeners = new Set<() => void>()

  async function configFor(personaId: string): Promise<LocalConfig> {
    return (await ipc('voice.local_config', {
      persona_context: { persona_id: personaId, hour: 12 },
      settings: { stt_engine: current.stt_engine, native_voice: current.native_voice, strategy: current.strategy },
    })) as LocalConfig
  }

  function speakAndWait(command: Record<string, unknown>): Promise<unknown> {
    return link.request(command, { until: (m) => eventName(m) === 'speak.done' })
  }

  return {
    settings: () => current,
    update(patch) {
      current = { ...current, ...patch }
      saveSettings(storage, current)
      for (const listener of [...listeners]) listener()
      return current
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    preparedVoice(personaId, hash) {
      const entry = prepared[personaId]
      return entry && entry.hash === hash ? entry.ref_voice : undefined
    },
    async nativeVoices() {
      const reply = await link.request({ cmd: 'voices.native' })
      return Array.isArray(reply.voices) ? (reply.voices as NativeVoice[]) : []
    },
    async installModels(names, onProgress) {
      // The click on Install is the consent; nothing calls this on its own.
      await link.request(
        { cmd: 'models.install', names },
        {
          until: (m) => eventName(m) === 'models.done',
          onMessage: (m) => {
            if (eventName(m) === 'models.progress') onProgress?.(typeof m.name === 'string' ? m.name : 'working')
          },
        },
      )
    },
    async prepareVoices(onProgress) {
      let done = 0
      for (const id of AUDITION_PERSONAS) {
        const config = await configFor(id)
        const result = await link.request(
          { cmd: 'persona.prepare', persona_id: id, design_prompt: config.design_prompt },
          { until: (m) => eventName(m) === 'prepare.done' },
        )
        if (typeof result.ref_voice === 'string') {
          prepared = { ...prepared, [id]: { ref_voice: result.ref_voice, hash: config.design_prompt_hash } }
          try {
            storage?.setItem(PREPARED_KEY, JSON.stringify(prepared))
          } catch {
            // The clip exists on disk; it just is not remembered after a restart.
          }
        }
        done += 1
        onProgress?.(done, AUDITION_PERSONAS.length)
      }
      return done
    },
    async audition(personaId) {
      const config = await configFor(personaId)
      const ref = config.persona.strategy === 'designed' ? prepared[personaId] : undefined
      const persona = ref && ref.hash === config.design_prompt_hash ? { ...config.persona, ref_voice: ref.ref_voice } : config.persona
      await speakAndWait({
        cmd: 'speak',
        segments: [...AUDITION_LINES.map((text) => ({ text, register: 'persona' })), { text: AUDITION_NEUTRAL_LINE, register: 'neutral' }],
        persona,
        native_voice: current.native_voice,
        volume: 1,
      })
    },
    async auditionAll(onPersona) {
      for (const id of AUDITION_PERSONAS) {
        onPersona?.(id)
        await this.audition(id)
      }
    },
    dispose: () => link.dispose(),
  }
}
