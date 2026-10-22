import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Button } from '../components/ui/button'
import {
  AUDITION_PERSONAS,
  MODEL_SIZES,
  NATIVE_VOICE_HINT,
  describeVoice,
  type NativeVoice,
  type VoiceSettingsController,
} from './localSettings'
import type { LocalVoiceSettings } from './types'
import { systemNames } from '../lib/systemNames'

const selectClass = 'h-8 rounded-md border border-control bg-background px-2 text-sm'

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {children}
    </label>
  )
}

/**
 * Voice settings and audition. The three install and prepare actions are explicit clicks; nothing here
 * downloads a model on its own. Names, lines and sizes are data in `localSettings.ts`.
 */
export function VoiceSettingsPanel({ controller }: { controller: VoiceSettingsController }) {
  const settings = useSyncExternalStore(controller.subscribe, controller.settings, controller.settings)
  const saveError = useSyncExternalStore(controller.subscribe, controller.error, controller.error)
  const [voices, setVoices] = useState<NativeVoice[]>([])
  const [status, setStatus] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const titleId = useId()

  useEffect(() => {
    void controller.load()
  }, [controller])

  useEffect(() => {
    let live = true
    controller
      .nativeVoices()
      .then((list) => live && setVoices(list))
      .catch(() => live && setStatus('Voice engine not available; the list of system voices could not be read.'))
    return () => {
      live = false
    }
  }, [controller])

  async function run(label: string, action: () => Promise<unknown>): Promise<void> {
    setBusy(true)
    setStatus(label)
    try {
      await action()
      setStatus('Done.')
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'That did not work.')
    } finally {
      setBusy(false)
    }
  }

  const set = <K extends keyof LocalVoiceSettings>(key: K, value: LocalVoiceSettings[K]) => controller.update({ [key]: value })

  return (
    <section data-panel="voice-settings" aria-labelledby={titleId} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 text-card-foreground">
      <h2 id={titleId} className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Voice</h2>

      <Row label="Voice mode">
        <select aria-label="Voice mode" className={selectClass} value={settings.mode} onChange={(e) => set('mode', e.target.value as LocalVoiceSettings['mode'])}>
          <option value="dictate">Dictate (on-device, text only)</option>
          <option value="local">Local (audio stays on {systemNames().thisDevice})</option>
          <option value="realtime">Realtime (OpenAI)</option>
        </select>
      </Row>
      <Row label="Listening engine">
        <select aria-label="Listening engine" className={selectClass} value={settings.stt_engine} onChange={(e) => set('stt_engine', e.target.value as LocalVoiceSettings['stt_engine'])}>
          <option value="apple">Apple (on-device)</option>
          <option value="parakeet">Parakeet (open source)</option>
        </select>
      </Row>
      <Row label="Persona voice">
        <select aria-label="Persona voice" className={selectClass} value={settings.strategy} onChange={(e) => set('strategy', e.target.value as LocalVoiceSettings['strategy'])}>
          <option value="designed">Designed</option>
          <option value="instruct">Instruct</option>
          <option value="kokoro">Kokoro</option>
          <option value="native">Native</option>
        </select>
      </Row>
      <Row label="System voice">
        <select aria-label="System voice" className={selectClass} value={settings.native_voice} onChange={(e) => set('native_voice', e.target.value)}>
          <option value="">Best available</option>
          {voices.map((voice) => (
            <option key={voice.id} value={voice.id}>
              {describeVoice(voice)}
            </option>
          ))}
        </select>
      </Row>
      <p data-hint="native-voice" className="text-xs text-muted-foreground">
        {NATIVE_VOICE_HINT}
      </p>

      <div data-section="models" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Models</h3>
        <p className="text-xs text-muted-foreground">
          Optional downloads for persona voices and the Parakeet engine. Nothing is downloaded until you press Install.
        </p>
        <ul className="flex flex-col gap-1 text-sm">
          {MODEL_SIZES.map((model) => (
            <li key={model.name} data-model={model.name} className="flex justify-between gap-2">
              <span>{model.label}</span>
              <span className="text-muted-foreground">{model.size}</span>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void run('Installing models…', () => controller.installModels(MODEL_SIZES.map((m) => m.name), (name) => setStatus(`Installing ${name}…`)))}
          >
            Install
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void run('Preparing voices…', () => controller.prepareVoices((done, total) => setStatus(`Prepared ${done} of ${total} voices…`)))}
          >
            Prepare voices
          </Button>
        </div>
      </div>

      <div data-section="audition" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Audition</h3>
        <p className="text-xs text-muted-foreground">Each persona reads three fixed lines through the current engine, then a neutral line in the system voice.</p>
        <div className="flex flex-wrap gap-2">
          {AUDITION_PERSONAS.map((id) => (
            <Button key={id} variant="outline" size="sm" disabled={busy} data-audition={id} onClick={() => void run(`Playing ${id}…`, () => controller.audition(id))}>
              {id}
            </Button>
          ))}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void run('Playing all…', () => controller.auditionAll((id) => setStatus(`Playing ${id}…`)))}>
            Audition all
          </Button>
        </div>
      </div>
      <span className="text-xs text-muted-foreground" role="status" aria-live="polite">
        {status ?? ''}
      </span>
      {saveError ? (
        <p role="alert" data-notice className="text-xs text-destructive">
          {saveError}
        </p>
      ) : null}
    </section>
  )
}
