import { createHelperLink, eventName, type HelperLink } from './helperLink'
import { DEFAULT_LOCAL_SETTINGS } from './localClient'
import type { IpcCall, LocalConfig, LocalVoiceSettings, VoiceIo } from './types'

/** The webview's old storage keys (T-308). Read once to migrate into the host's settings, then removed. */
export const SETTINGS_KEY = 'omnis.voice.settings'
export const PREPARED_KEY = 'omnis.voice.prepared'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

type Prepared = Record<string, { ref_voice: string; hash: string }>

/** The voice keys of the host's `settings.json` (`settings_get`). */
export interface VoiceHostValues {
  voice_mode?: string | null
  voice_stt_engine?: string | null
  voice_strategy?: string | null
  voice_native_voice?: string | null
  voice_prepared?: Prepared | null
  voice_migrated?: boolean
}
/** The voice keys `settings_patch` accepts. The host validates them again. */
export interface VoiceHostPatch {
  voice_mode?: LocalVoiceSettings['mode']
  voice_stt_engine?: LocalVoiceSettings['stt_engine']
  voice_strategy?: LocalVoiceSettings['strategy']
  voice_native_voice?: string
  voice_prepared?: Prepared
  voice_migrated?: boolean
}
/** The slice of the shell's host commands the controller needs. */
export interface VoiceSettingsHost {
  getSettings(): Promise<VoiceHostValues>
  patchSettings(patch: VoiceHostPatch): Promise<VoiceHostValues>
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
  // Windows and Linux (T-420). The speech sidecar installs the set that fits its platform and skips the other.
  { name: 'parakeet-tdt-0.6b-v3-onnx', label: 'Parakeet TDT 0.6B v3, ONNX (listening engine on Windows and Linux)', size: 'about 0.7 GB' },
  { name: 'kokoro-82m-onnx', label: 'Kokoro 82M, ONNX (persona voices on Windows and Linux)', size: 'about 0.3 GB' },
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

/** Any value, including junk, becomes a valid settings object. */
export function normalizeSettings(value: Partial<Record<keyof LocalVoiceSettings, unknown>> | null | undefined): LocalVoiceSettings {
  const v = value ?? {}
  return {
    mode: v.mode === 'realtime' || v.mode === 'dictate' ? v.mode : 'local',
    stt_engine: v.stt_engine === 'parakeet' ? 'parakeet' : 'apple',
    native_voice: typeof v.native_voice === 'string' ? v.native_voice.slice(0, 200) : '',
    strategy: v.strategy === 'instruct' || v.strategy === 'kokoro' || v.strategy === 'native' ? v.strategy : 'designed',
  }
}

const fromHost = (values: VoiceHostValues): LocalVoiceSettings =>
  normalizeSettings({ mode: values.voice_mode, stt_engine: values.voice_stt_engine, native_voice: values.voice_native_voice, strategy: values.voice_strategy })

const toHostPatch = (patch: Partial<LocalVoiceSettings>): VoiceHostPatch => ({
  ...(patch.mode !== undefined ? { voice_mode: patch.mode } : {}),
  ...(patch.stt_engine !== undefined ? { voice_stt_engine: patch.stt_engine } : {}),
  ...(patch.strategy !== undefined ? { voice_strategy: patch.strategy } : {}),
  ...(patch.native_voice !== undefined ? { voice_native_voice: patch.native_voice } : {}),
})

/** Same rule the host enforces: an absolute .wav path (any OS) without `..` or control characters. */
// Absolute on any OS the host runs on: `/x`, `C:\x` or `C:/x`, `\\server\share`.
const ABSOLUTE_CLIP = /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\/])/
const validClip = (path: string) => ABSOLUTE_CLIP.test(path) && path.endsWith('.wav') && path.length <= 1000 && !path.split(/[\\/]/).includes('..') && !/[\u0000-\u001f\u007f]/.test(path)

function sanitizePrepared(value: unknown): Prepared {
  if (typeof value !== 'object' || value === null) return {}
  const out: Prepared = {}
  for (const [id, entry] of Object.entries(value)) {
    const e = entry as { ref_voice?: unknown; hash?: unknown } | null
    if (/^[a-z0-9_-]{1,40}$/.test(id) && typeof e?.ref_voice === 'string' && typeof e.hash === 'string' && validClip(e.ref_voice) && /^[A-Za-z0-9]{1,128}$/.test(e.hash)) {
      out[id] = { ref_voice: e.ref_voice, hash: e.hash }
    }
  }
  return out
}

/** Old localStorage values, or null when there are none. Used once, by the migration. */
export function readLegacySettings(storage: StorageLike | null): LocalVoiceSettings | null {
  try {
    const raw = storage?.getItem(SETTINGS_KEY)
    return raw ? normalizeSettings(JSON.parse(raw) as Partial<LocalVoiceSettings>) : null
  } catch {
    return null
  }
}

function readLegacyPrepared(storage: StorageLike | null): Prepared {
  try {
    const raw = storage?.getItem(PREPARED_KEY)
    return raw ? sanitizePrepared(JSON.parse(raw)) : {}
  } catch {
    return {}
  }
}

function clearLegacy(storage: StorageLike | null): void {
  try {
    storage?.removeItem?.(SETTINGS_KEY)
    storage?.removeItem?.(PREPARED_KEY)
  } catch {
    // A blocked storage keeps its stale copy; the migration flag in the host stops it being read again.
  }
}

export interface VoiceSettingsController {
  /** Reads the host's settings once, moving any old localStorage values into them the first time. Safe to call again. */
  load(): Promise<void>
  settings(): LocalVoiceSettings
  /** The last save failure, or null. A failed save puts the previous value back. */
  error(): string | null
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

export function createVoiceSettingsController(options: {
  ipc: IpcCall
  io: VoiceIo
  host: VoiceSettingsHost
  /** The webview's old storage, read once for the migration. */
  legacyStorage?: StorageLike | null
}): VoiceSettingsController {
  const { ipc, host } = options
  const legacy = options.legacyStorage ?? null
  const link: HelperLink = createHelperLink(options.io)
  let current: LocalVoiceSettings = { ...DEFAULT_LOCAL_SETTINGS }
  let prepared: Prepared = {}
  let lastError: string | null = null
  let loading: Promise<void> | null = null
  /** Saves run one after another, so the last choice is the one on disk. */
  let saves: Promise<unknown> = Promise.resolve()
  const listeners = new Set<() => void>()
  const notify = () => {
    for (const listener of [...listeners]) listener()
  }
  const describe = (error: unknown) => (error instanceof Error && error.message ? error.message : 'Voice settings could not be saved.')

  function apply(values: VoiceHostValues): void {
    current = fromHost(values)
    prepared = sanitizePrepared(values.voice_prepared)
  }

  async function loadOnce(): Promise<void> {
    try {
      let saved = await host.getSettings()
      if (!saved.voice_migrated) {
        // Once: move what the old build kept in localStorage, then mark it done either way.
        const old = readLegacySettings(legacy)
        const oldPrepared = readLegacyPrepared(legacy)
        const patch: VoiceHostPatch = {
          voice_migrated: true,
          ...(old ? toHostPatch(old) : {}),
          ...(Object.keys(oldPrepared).length > 0 ? { voice_prepared: oldPrepared } : {}),
        }
        try {
          saved = await host.patchSettings(patch)
          clearLegacy(legacy)
        } catch (error) {
          // Keep the old values for this session and try again next start; nothing is dropped.
          saved = {
            ...saved,
            ...(old ? { voice_mode: old.mode, voice_stt_engine: old.stt_engine, voice_strategy: old.strategy, voice_native_voice: old.native_voice } : {}),
            voice_prepared: oldPrepared,
          }
          lastError = describe(error)
        }
      }
      apply(saved)
    } catch (error) {
      lastError = describe(error)
    }
    notify()
  }

  function save(patch: VoiceHostPatch, revert: () => void): void {
    saves = saves
      .then(() => loading)
      .then(() => host.patchSettings(patch))
      .then(
        () => {
          if (lastError !== null) {
            lastError = null
            notify()
          }
        },
        (error: unknown) => {
          revert()
          lastError = describe(error)
          notify()
        },
      )
  }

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
    load() {
      loading ??= loadOnce()
      return loading
    },
    settings: () => current,
    error: () => lastError,
    update(patch) {
      const before = current
      current = { ...current, ...patch }
      const keys = Object.keys(patch) as Array<keyof LocalVoiceSettings>
      save(toHostPatch(patch), () => {
        const restored: Record<string, unknown> = { ...current }
        for (const key of keys) restored[key] = before[key]
        current = restored as unknown as LocalVoiceSettings
      })
      notify()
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
          const next: Prepared = { ...prepared, [id]: { ref_voice: result.ref_voice, hash: config.design_prompt_hash } }
          prepared = next
          // The clip exists on disk either way; if the host refuses to remember it the error shows and the clip is used this session.
          save({ voice_prepared: next }, () => {})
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
