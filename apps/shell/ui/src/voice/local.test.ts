import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createLocalVoiceClient } from './localClient'
import { createVoiceClient } from './client'
import {
  AUDITION_LINES,
  AUDITION_PERSONAS,
  NATIVE_VOICE_HINT,
  PREPARED_KEY,
  SETTINGS_KEY,
  createVoiceSettingsController,
  normalizeSettings,
  readLegacySettings,
  type StorageLike,
} from './localSettings'
import { createFakeVoiceHost } from '../testing/fakeVoiceHost'
import { VoiceSettingsPanel } from './VoiceSettings'
import { VoicePanel } from './VoiceOrb'
import type { HelperMessage, LocalConfig, LocalVoiceSettings, VoiceClientSurface, VoiceIo } from './types'

const flush = () => new Promise((r) => setTimeout(r, 0))
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await flush()
}

function fakeIo(autoReply?: (command: Record<string, any>, emit: (m: HelperMessage) => void) => void, failWith?: Error) {
  const sent: Array<Record<string, any>> = []
  const handlers = new Set<(m: HelperMessage) => void>()
  const emit = (message: HelperMessage) => handlers.forEach((h) => h(message))
  const io: VoiceIo = {
    async send(command) {
      if (failWith) throw failWith
      sent.push(command as Record<string, any>)
      const cmd = command as Record<string, any>
      // Like the real helper, listen commands are answered.
      if (cmd.cmd === 'listen.start' || cmd.cmd === 'listen.stop') setTimeout(() => emit({ id: cmd.id, ok: true }), 0)
      if (autoReply) setTimeout(() => autoReply(cmd, emit), 0)
    },
    async onEvent(handler) {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    },
  }
  return { io, sent, emit, listeners: () => handlers.size, cmds: () => sent.map((c) => c.cmd) }
}

const CONFIG: LocalConfig = {
  mode: 'voice',
  glossary: ['Amy', 'Omnis'],
  stt_engine: 'parakeet',
  native_voice: 'com.apple.voice.compact.en-US.Samantha',
  persona: { id: 'velvet', strategy: 'designed', kokoro_voice: 'af_nicole', speed: 0.9 },
  design_prompt: 'A synthetic adult female voice: low, warm.',
  design_prompt_hash: 'abc123',
}

function rig(replies: Record<string, (params: any) => unknown> = {}, options: { io?: ReturnType<typeof fakeIo>; prepared?: string } = {}) {
  const h = options.io ?? fakeIo()
  const calls: Array<{ method: string; params: any }> = []
  const states: string[] = []
  const errors: string[] = []
  const client = createLocalVoiceClient({
    ipc: async (method, params) => {
      calls.push({ method, params })
      if (replies[method]) return replies[method]!(params)
      if (method === 'voice.local_config') return CONFIG
      if (method === 'voice.turn') return { segments: [{ kind: 'plain', text: 'Sure thing.', register: 'persona' }] }
      return { ok: true, message: 'Cancelled.' }
    },
    io: h.io,
    settings: () => ({ mode: 'local', stt_engine: 'parakeet', native_voice: 'v1', strategy: 'designed' }),
    preparedVoice: (id, hash) => (options.prepared && id === 'velvet' && hash === 'abc123' ? options.prepared : undefined),
    onState: (s) => states.push(s),
    onError: (m) => errors.push(m),
  })
  return { client, h, calls, states, errors, methods: () => calls.map((c) => c.method) }
}

describe('T-308 local voice client: press and release', () => {
  it('press stops playback, reads the config, then starts listening with the engine and glossary; release stops listening', async () => {
    const r = rig()
    await r.client.pressTalk()
    expect(r.h.cmds()).toEqual(['stop', 'listen.start'])
    expect(r.h.sent[1]).toMatchObject({ engine: 'parakeet', glossary: ['Amy', 'Omnis'] })
    expect(r.calls[0]).toMatchObject({ method: 'voice.local_config', params: { settings: { stt_engine: 'parakeet', native_voice: 'v1', strategy: 'designed' } } })
    expect(r.client.state).toBe('listening')
    r.client.releaseTalk()
    await settle()
    expect(r.h.cmds()).toEqual(['stop', 'listen.start', 'listen.stop'])
    expect(r.client.state).toBe('thinking')
  })

  it('a quick release before the config arrives never starts listening', async () => {
    let release: (value: LocalConfig) => void = () => {}
    const r = rig({ 'voice.local_config': () => new Promise<LocalConfig>((resolve) => (release = resolve)) })
    const pressing = r.client.pressTalk()
    await settle()
    r.client.releaseTalk()
    release(CONFIG)
    await pressing
    expect(r.h.cmds()).toEqual(['stop'])
    expect(r.client.state).toBe('idle')
  })

  it('press while speaking flushes playback first', async () => {
    const r = rig()
    r.h.emit({ event: 'speak.started' })
    await r.client.pressTalk()
    expect(r.h.cmds()[0]).toBe('stop')
  })
})

describe('T-308 local voice client: listen.final', () => {
  it('sends the transcript to voice.turn and speaks the returned segments with the persona block', async () => {
    const r = rig()
    await r.client.pressTalk()
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: 'open the downloads folder', engine: 'parakeet', ms: 120 })
    await settle()
    expect(r.calls.find((c) => c.method === 'voice.turn')?.params).toMatchObject({ transcript: 'open the downloads folder', conversation_id: r.client.sessionId })
    const speak = r.h.sent.find((c) => c.cmd === 'speak')!
    expect(speak.segments).toEqual([{ text: 'Sure thing.', register: 'persona' }])
    expect(speak.persona).toMatchObject({ id: 'velvet', strategy: 'designed', speed: 0.9 })
    expect(speak.native_voice).toBe(CONFIG.native_voice)
    r.h.emit({ event: 'speak.started' })
    expect(r.client.state).toBe('speaking')
    r.h.emit({ event: 'speak.done' })
    expect(r.client.state).toBe('idle')
    expect(r.states).toEqual(['listening', 'thinking', 'speaking', 'idle'])
  })

  it('passes the prepared reference clip when its prompt is current', async () => {
    const r = rig({}, { prepared: '/Users/a/.omnis/voices/velvet.wav' })
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'hello' })
    await settle()
    expect(r.h.sent.find((c) => c.cmd === 'speak')!.persona.ref_voice).toBe('/Users/a/.omnis/voices/velvet.wav')
  })

  it('a stop phrase cancels: flush, cancel the task, no model turn', async () => {
    const r = rig()
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'Stop.' })
    await settle()
    expect(r.methods()).not.toContain('voice.turn')
    expect(r.calls.find((c) => c.method === 'voice.tool_call')?.params).toEqual({ tool: 'cancel' })
    expect(r.h.cmds().filter((c) => c === 'stop')).toHaveLength(2)
    expect(r.client.state).toBe('idle')
  })

  it('with a voice approval pending, a final transcript is relayed as approve and the reply is spoken neutrally', async () => {
    const r = rig({ 'voice.tool_call': () => ({ ok: true, message: 'Approved.' }) })
    r.client.handleNarration({
      task_id: 't1',
      awaiting_voice_approval: true,
      segments: [
        { kind: 'plain', text: 'Please confirm:', register: 'persona' },
        { kind: 'path', text: 'Send a message to amy at example dot com.', register: 'neutral' },
      ],
    })
    await settle()
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'yes please' })
    await settle()
    expect(r.methods()).not.toContain('voice.turn')
    expect(r.calls.find((c) => c.method === 'voice.tool_call')?.params).toEqual({ tool: 'approve', transcript: 'yes please' })
    const speaks = r.h.sent.filter((c) => c.cmd === 'speak')
    expect(speaks.at(-1)!.segments).toEqual([{ text: 'Approved.', register: 'neutral' }])
    // Approved: the next utterance goes to the model again.
    r.h.emit({ event: 'listen.final', text: 'thanks' })
    await settle()
    expect(r.methods()).toContain('voice.turn')
  })

  it('a refused approval is spoken neutrally and stays pending', async () => {
    const r = rig({ 'voice.tool_call': () => ({ ok: false, message: 'I cannot approve that by voice. Please use the confirm sheet.' }) })
    r.client.handleNarration({ task_id: 't1', awaiting_voice_approval: true, segments: [{ kind: 'path', text: 'Send it.', register: 'neutral' }] })
    await settle()
    r.h.emit({ event: 'listen.final', text: 'yes' })
    await settle()
    expect(r.h.sent.filter((c) => c.cmd === 'speak').at(-1)!.segments[0]).toEqual({ text: 'I cannot approve that by voice. Please use the confirm sheet.', register: 'neutral' })
    r.h.emit({ event: 'listen.final', text: 'yes' })
    await settle()
    expect(r.calls.filter((c) => c.method === 'voice.tool_call')).toHaveLength(2)
    expect(r.methods()).not.toContain('voice.turn')
  })

  it('a reply that arrives after a new press is dropped, not spoken', async () => {
    let answer: (v: unknown) => void = () => {}
    const r = rig({ 'voice.turn': () => new Promise((resolve) => (answer = resolve)) })
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'first' })
    await settle()
    await r.client.pressTalk()
    answer({ segments: [{ kind: 'plain', text: 'Late.', register: 'persona' }] })
    await settle()
    expect(r.h.sent.some((c) => c.cmd === 'speak')).toBe(false)
  })

  it('an empty transcript goes back to idle without a model call', async () => {
    const r = rig()
    await r.client.pressTalk()
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: '   ' })
    await settle()
    expect(r.methods()).not.toContain('voice.turn')
    expect(r.client.state).toBe('idle')
  })
})

describe('T-308 local voice client: narration, errors and lifecycle', () => {
  it('speaks narration directly with no model call and keeps each segment register', async () => {
    const r = rig()
    r.client.handleNarration({
      task_id: 't1',
      awaiting_voice_approval: false,
      segments: [
        { kind: 'plain', text: 'That did not work.', register: 'persona' },
        { kind: 'error', text: 'Permission denied for /work/old.txt', register: 'neutral' },
      ],
    })
    await settle()
    expect(r.methods()).toEqual(['voice.local_config'])
    expect(r.h.sent.find((c) => c.cmd === 'speak')!.segments).toEqual([
      { text: 'That did not work.', register: 'persona' },
      { text: 'Permission denied for /work/old.txt', register: 'neutral' },
    ])
  })

  it('reports a missing voice engine and leaves the text bar alone', async () => {
    const io = fakeIo(undefined, new Error('voice engine not installed'))
    const r = rig({}, { io })
    await r.client.pressTalk()
    expect(r.errors).toEqual(['voice engine not installed'])
    expect(r.client.state).toBe('idle')
    expect(r.methods()).not.toContain('voice.turn')
  })

  it('a helper error and a helper restart surface a message and reset the orb', async () => {
    const r = rig()
    await r.client.pressTalk()
    r.h.emit({ event: 'error', code: 'stt_assets_missing', message: 'Speech assets are missing.' })
    expect(r.errors).toEqual(['Speech assets are missing.'])
    expect(r.client.state).toBe('idle')
    await r.client.pressTalk()
    r.h.emit({ event: 'helper.exited' })
    expect(r.errors.at(-1)).toBe('The voice engine restarted.')
    expect(r.client.state).toBe('idle')
  })

  it('a failed turn is reported and nothing is spoken', async () => {
    const r = rig({ 'voice.turn': () => Promise.reject(new Error('could not reach the voice model; use the text bar')) })
    await r.client.pressTalk()
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: 'hello' })
    await settle()
    expect(r.errors).toEqual(['could not reach the voice model; use the text bar'])
    expect(r.h.sent.some((c) => c.cmd === 'speak')).toBe(false)
    expect(r.client.state).toBe('idle')
  })

  it('close drops the conversation on the daemon and unsubscribes from the helper', async () => {
    const r = rig()
    await r.client.pressTalk()
    const id = r.client.sessionId
    r.client.close()
    await settle()
    expect(r.calls.at(-1)).toEqual({ method: 'voice.close', params: { conversation_id: id } })
    expect(r.h.listeners()).toBe(0)
    expect(r.client.sessionId).not.toBe(id)
  })

  it('both clients offer the same surface to the host', () => {
    const local: VoiceClientSurface = rig().client
    const realtime: VoiceClientSurface = createVoiceClient({
      ipc: async () => ({}),
      createPeerConnection: () => {
        throw new Error('not used')
      },
      getUserMedia: async () => ({ getAudioTracks: () => [] }),
    })
    for (const client of [local, realtime]) {
      for (const method of ['pressTalk', 'releaseTalk', 'setSessionOpen', 'requestReconfigure', 'handleNarration', 'stop', 'close'] as const) {
        expect(typeof client[method], method).toBe('function')
      }
    }
  })

  it('VoicePanel renders for either mode', () => {
    const options = { ipc: async () => ({}), createPeerConnection: () => ({}) as never, getUserMedia: async () => ({ getAudioTracks: () => [] }) }
    const local = { ipc: async () => ({}), io: fakeIo().io }
    for (const mode of ['dictate', 'local', 'realtime'] as const) {
      const html = renderToStaticMarkup(createElement(VoicePanel, { options, local, mode }))
      expect(html).toContain('data-panel="voice"')
    }
  })
})

function memoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial }
  return { data, getItem: (k) => data[k] ?? null, setItem: (k, v) => void (data[k] = v), removeItem: (k) => void delete data[k] }
}

describe('T-308 settings, models and audition', () => {
  const makeController = (autoReply: Parameters<typeof fakeIo>[0], initial: Parameters<typeof createFakeVoiceHost>[0] = { voice_migrated: true }, legacy: StorageLike | null = null) => {
    const h = fakeIo(autoReply)
    const fakeHost = createFakeVoiceHost(initial)
    const ipcCalls: Array<{ method: string; params: any }> = []
    const controller = createVoiceSettingsController({
      ipc: async (method, params) => {
        ipcCalls.push({ method, params })
        return { ...CONFIG, persona: { ...CONFIG.persona, id: (params as any).persona_context.persona_id }, design_prompt: `prompt for ${(params as any).persona_context.persona_id}` }
      },
      io: h.io,
      host: fakeHost.host,
      legacyStorage: legacy,
    })
    return { controller, h, ipcCalls, fakeHost }
  }

  it('settings default to dictate mode, and junk is normalised', () => {
    expect(normalizeSettings(null)).toEqual({ mode: 'dictate', stt_engine: 'apple', native_voice: '', strategy: 'designed' })
    expect(normalizeSettings({ mode: 'cloud', stt_engine: 7, strategy: 'clone', native_voice: 'x'.repeat(300) })).toEqual({
      mode: 'dictate',
      stt_engine: 'apple',
      native_voice: 'x'.repeat(200),
      strategy: 'designed',
    })
    expect(normalizeSettings({ mode: 'local' }).mode).toBe('local')
    expect(readLegacySettings(memoryStorage({ [SETTINGS_KEY]: '{nope' }))).toBeNull()
    expect(readLegacySettings(memoryStorage({ [SETTINGS_KEY]: JSON.stringify({ mode: 'realtime', stt_engine: 'parakeet', strategy: 'kokoro', native_voice: 'x' }) }))).toEqual({
      mode: 'realtime',
      stt_engine: 'parakeet',
      native_voice: 'x',
      strategy: 'kokoro',
    })
  })

  it('load reads the host settings; nothing is read from localStorage once migrated', async () => {
    const legacy = memoryStorage({ [SETTINGS_KEY]: JSON.stringify({ mode: 'realtime' }) })
    const { controller, fakeHost } = makeController(undefined, { voice_migrated: true, voice_mode: 'realtime', voice_stt_engine: 'parakeet', voice_strategy: 'native', voice_native_voice: 'abc' }, legacy)
    expect(controller.settings().mode).toBe('dictate')
    await controller.load()
    expect(controller.settings()).toEqual({ mode: 'realtime', stt_engine: 'parakeet', strategy: 'native', native_voice: 'abc' })
    expect(fakeHost.patches).toEqual([])
    expect(legacy.getItem(SETTINGS_KEY)).not.toBeNull()
  })

  it('migrates old localStorage values into the host once, then clears them', async () => {
    const legacy = memoryStorage({
      [SETTINGS_KEY]: JSON.stringify({ mode: 'realtime', stt_engine: 'parakeet', strategy: 'kokoro', native_voice: 'voice-1' }),
      [PREPARED_KEY]: JSON.stringify({
        velvet: { ref_voice: '/v/velvet.wav', hash: 'abc123' },
        bold: { ref_voice: '/v/../etc/bold.wav', hash: 'abc123' },
        soft: { ref_voice: 'relative.wav', hash: 'abc123' },
        cute: { ref_voice: '/v/cute.mp3', hash: 'abc123' },
      }),
    })
    const { controller, fakeHost } = makeController(undefined, {}, legacy)
    await controller.load()
    expect(fakeHost.patches).toEqual([
      {
        voice_migrated: true,
        voice_mode: 'realtime',
        voice_stt_engine: 'parakeet',
        voice_strategy: 'kokoro',
        voice_native_voice: 'voice-1',
        // Only the clip with an absolute .wav path and no `..` is carried over.
        voice_prepared: { velvet: { ref_voice: '/v/velvet.wav', hash: 'abc123' } },
      },
    ])
    expect(controller.settings()).toEqual({ mode: 'realtime', stt_engine: 'parakeet', strategy: 'kokoro', native_voice: 'voice-1' })
    expect(controller.preparedVoice('velvet', 'abc123')).toBe('/v/velvet.wav')
    expect(legacy.data).toEqual({})
    // A second load (or a second controller) does not migrate again.
    await controller.load()
    expect(fakeHost.patches).toHaveLength(1)
    const second = makeController(undefined, fakeHost.values(), legacy)
    await second.controller.load()
    expect(second.fakeHost.patches).toEqual([])
  })

  it('with nothing to migrate it only marks the migration done, and a blocked storage is harmless', async () => {
    const throwing: StorageLike = {
      getItem() {
        throw new Error('blocked')
      },
      setItem() {
        throw new Error('blocked')
      },
      removeItem() {
        throw new Error('blocked')
      },
    }
    const { controller, fakeHost } = makeController(undefined, {}, throwing)
    await controller.load()
    expect(fakeHost.patches).toEqual([{ voice_migrated: true }])
    expect(controller.settings().mode).toBe('dictate')
    expect(controller.error()).toBeNull()
  })

  it('a refused migration keeps the old values for the session and tries again next start', async () => {
    const legacy = memoryStorage({ [SETTINGS_KEY]: JSON.stringify({ mode: 'realtime' }) })
    const h = fakeIo()
    const fakeHost = createFakeVoiceHost({}, { failWith: () => new Error('settings.json is invalid') })
    const controller = createVoiceSettingsController({ ipc: async () => ({}), io: h.io, host: fakeHost.host, legacyStorage: legacy })
    await controller.load()
    expect(controller.settings().mode).toBe('realtime')
    expect(controller.error()).toBe('settings.json is invalid')
    expect(legacy.getItem(SETTINGS_KEY)).not.toBeNull()
  })

  it('update applies at once, saves through the host in order and notifies', async () => {
    const { controller, fakeHost } = makeController(undefined)
    await controller.load()
    let notified = 0
    controller.subscribe(() => (notified += 1))
    controller.update({ stt_engine: 'parakeet', strategy: 'native' })
    controller.update({ mode: 'realtime' })
    expect(controller.settings()).toMatchObject({ stt_engine: 'parakeet', strategy: 'native', mode: 'realtime' })
    expect(notified).toBe(2)
    await settle()
    expect(fakeHost.patches).toEqual([{ voice_stt_engine: 'parakeet', voice_strategy: 'native' }, { voice_mode: 'realtime' }])
  })

  it('a refused save puts the old value back and shows the error', async () => {
    let refuse = false
    const h = fakeIo()
    const fakeHost = createFakeVoiceHost({ voice_migrated: true }, { failWith: () => (refuse ? new Error('unknown listening engine') : null) })
    const controller = createVoiceSettingsController({ ipc: async () => ({}), io: h.io, host: fakeHost.host })
    await controller.load()
    refuse = true
    controller.update({ stt_engine: 'parakeet' })
    expect(controller.settings().stt_engine).toBe('parakeet')
    await settle()
    expect(controller.settings().stt_engine).toBe('apple')
    expect(controller.error()).toBe('unknown listening engine')
  })

  it('lists native voices with their quality from voices.native', async () => {
    const { controller } = makeController((cmd, emit) => {
      if (cmd.cmd === 'voices.native') emit({ id: cmd.id, ok: true, voices: [{ id: 'a', name: 'Samantha', language: 'en-US', quality: 'default' }] })
    })
    expect(await controller.nativeVoices()).toEqual([{ id: 'a', name: 'Samantha', language: 'en-US', quality: 'default' }])
  })

  it('Install sends models.install only when called and resolves on models.done', async () => {
    const { controller, h } = makeController((cmd, emit) => {
      if (cmd.cmd === 'models.install') {
        emit({ id: cmd.id, event: 'models.progress', name: 'kokoro-82m' })
        emit({ id: cmd.id, event: 'models.done' })
      }
    })
    expect(h.sent).toEqual([])
    const progress: string[] = []
    await controller.installModels(['kokoro-82m'], (name) => progress.push(name))
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ cmd: 'models.install', names: ['kokoro-82m'] })
    expect(progress).toEqual(['kokoro-82m'])
  })

  it('Prepare voices runs persona.prepare for each persona and remembers the clip by prompt hash', async () => {
    const { controller, h, fakeHost } = makeController((cmd, emit) => {
      if (cmd.cmd === 'persona.prepare') emit({ id: cmd.id, event: 'prepare.done', ref_voice: `/v/${cmd.persona_id}.wav` })
    })
    const progress: number[] = []
    expect(await controller.prepareVoices((done) => progress.push(done))).toBe(AUDITION_PERSONAS.length)
    expect(h.sent.map((c) => c.persona_id)).toEqual([...AUDITION_PERSONAS])
    expect(h.sent[0]!.design_prompt).toBe('prompt for velvet')
    expect(progress.at(-1)).toBe(AUDITION_PERSONAS.length)
    expect(controller.preparedVoice('velvet', 'abc123')).toBe('/v/velvet.wav')
    expect(controller.preparedVoice('velvet', 'changed')).toBeUndefined()
    await settle()
    expect(fakeHost.values().voice_prepared?.velvet?.ref_voice).toBe('/v/velvet.wav')
    expect(Object.keys(fakeHost.values().voice_prepared ?? {})).toEqual([...AUDITION_PERSONAS])
  })

  it('audition plays three fixed persona lines then one neutral line', async () => {
    const { controller, h } = makeController((cmd, emit) => {
      if (cmd.cmd === 'speak') emit({ id: cmd.id, event: 'speak.done' })
    })
    await controller.audition('bold')
    const speak = h.sent[0]!
    expect(speak.cmd).toBe('speak')
    expect(speak.persona.id).toBe('bold')
    expect(speak.segments.map((s: any) => s.register)).toEqual(['persona', 'persona', 'persona', 'neutral'])
    expect(speak.segments.slice(0, 3).map((s: any) => s.text)).toEqual([...AUDITION_LINES])
    await controller.auditionAll()
    expect(h.sent.filter((c) => c.cmd === 'speak')).toHaveLength(1 + AUDITION_PERSONAS.length)
  })

  it('an engine error rejects the request instead of hanging', async () => {
    const { controller } = makeController((cmd, emit) => emit({ id: cmd.id, event: 'error', code: 'sidecar_failed', message: 'The speech engine failed.' }))
    await expect(controller.prepareVoices()).rejects.toThrow('The speech engine failed.')
  })

  it('the settings panel shows mode, engine, strategy, native voice quality hint, model sizes and the explicit actions', () => {
    const { controller } = makeController(undefined)
    const html = renderToStaticMarkup(createElement(VoiceSettingsPanel, { controller }))
    expect(html).toContain('Voice mode')
    expect(html).toContain('Listening engine')
    expect(html).toContain('Persona voice')
    expect(html).toContain('System voice')
    expect(html).toContain('Parakeet')
    expect(html).toContain('Kokoro')
    expect(html).toContain(NATIVE_VOICE_HINT.replace('→', '→'))
    expect(html).toContain('Premium or Enhanced')
    expect(html).toContain('about 3.4 GB')
    expect(html).toContain('>Install<')
    expect(html).toContain('>Prepare voices<')
    for (const id of AUDITION_PERSONAS) expect(html).toContain(`data-audition="${id}"`)
    expect(html).toContain('Audition all')
  })

  it('the settings type stays in step with the daemon enums', () => {
    const settings: LocalVoiceSettings = { mode: 'local', stt_engine: 'apple', native_voice: '', strategy: 'designed' }
    expect(settings.mode).toBe('local')
  })
})
