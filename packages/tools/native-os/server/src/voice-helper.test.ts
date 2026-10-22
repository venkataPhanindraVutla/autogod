import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildVoiceHelper, installFakeSidecar, toneWav, VoiceSession } from './testing/voice-helper.js'

// These suites compile or drive the Swift helper, which only exists on macOS (ADR-0010 §10).
const notDarwin = process.platform !== 'darwin'

/**
 * T-307: `omnis-voice-helper --voice` against ADR-0009 appendix A, with OMNIS_VOICE_FAKE=1 (no
 * devices, no Speech assets, no models) and a fake sidecar script for appendix B.
 */
let binary: string
let dir: string
let sidecar: string
let wav: string
const sessions: VoiceSession[] = []

beforeAll(async () => {
  if (notDarwin) return
  binary = await buildVoiceHelper()
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-voice-test-'))
  sidecar = installFakeSidecar(dir)
  wav = path.join(dir, 'input.wav')
  writeFileSync(wav, toneWav(1))
}, 240_000)

afterEach(() => {
  for (const s of sessions.splice(0)) s.kill()
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

let counter = 0
function start(env: Record<string, string> = {}, withSidecar = true): { session: VoiceSession; log: string } {
  const log = path.join(dir, `sidecar-${++counter}.log`)
  const session = new VoiceSession(binary, {
    OMNIS_VOICE_FAKE_INPUT: wav,
    FAKE_SIDECAR_LOG: log,
    ...(withSidecar ? { OMNIS_VOICE_FAKE_SIDECAR: sidecar } : {}),
    ...env,
  })
  sessions.push(session)
  return { session, log }
}

const logEntries = (log: string): Array<Record<string, unknown>> =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []

const persona = (strategy: string, extra: Record<string, unknown> = {}) => ({
  id: 'velvet',
  strategy,
  speed: 1,
  ...extra,
})

async function ready(session: VoiceSession): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const id = session.send({ cmd: 'status' })
    const reply = await session.reply(id)
    if (reply.sidecar === 'ready') return
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('sidecar never became ready')
}

describe.skipIf(notDarwin)('protocol round trips (appendix A)', () => {
  it('status reports engines, sidecar state and models', async () => {
    const { session } = start()
    await ready(session)
    const reply = await session.reply(session.send({ cmd: 'status' }))
    expect(reply).toMatchObject({ ok: true, stt_engines: ['apple', 'parakeet'], sidecar: 'ready' })
    expect(reply.models).toEqual({ 'apple-stt': 'installed', 'kokoro-82m': 'installed' })
  })

  it('without a sidecar the state is absent and only apple is offered', async () => {
    const { session } = start({}, false)
    const reply = await session.reply(session.send({ cmd: 'status' }))
    expect(reply).toMatchObject({ ok: true, stt_engines: ['apple'], sidecar: 'absent' })
  })

  it('frames replies without an event key, failures with code and message, and events with an id', async () => {
    const { session } = start({}, false)
    const ok = await session.reply(session.send({ cmd: 'stop' }))
    expect(ok).toEqual({ id: ok.id, ok: true })
    const bad = await session.reply(session.send({ cmd: 'listen.stop' }))
    expect(Object.keys(bad).sort()).toEqual(['code', 'id', 'message', 'ok'])
    expect(bad.ok).toBe(false)
    const speak = session.send({ cmd: 'speak', segments: [{ text: 'hi', register: 'neutral' }], persona: persona('native'), native_voice: '', volume: 1 })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === speak)
    for (const event of session.events.filter((e) => e.event)) expect(event.id === undefined || typeof event.id === 'string').toBe(true)
    expect(session.of('speak.started', speak)).toHaveLength(1)
  })

  it('voices.native lists id, name, language and quality', async () => {
    const { session } = start({}, false)
    const reply = await session.reply(session.send({ cmd: 'voices.native' }))
    expect(reply.voices).toEqual([
      { id: 'fake.voice.alpha', name: 'Alpha', language: 'en-US', quality: 'enhanced' },
      { id: 'fake.voice.beta', name: 'Beta', language: 'en-GB', quality: 'default' },
    ])
  })

  it.each([
    ['not json', 'bad_json'],
    [JSON.stringify({ cmd: 'status' }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'explode' }), 'bad_command'],
    [JSON.stringify({ id: 'x', cmd: 'listen.start', engine: 'whisper' }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'listen.start', engine: 'apple', glossary: Array(201).fill('a') }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'listen.start', engine: 'apple', glossary: ['a'.repeat(61)] }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'speak', segments: [], persona: persona('native') }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'speak', segments: Array(21).fill({ text: 'a', register: 'neutral' }), persona: persona('native') }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'speak', segments: [{ text: 'a', register: 'loud' }], persona: persona('native') }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'speak', segments: [{ text: 'a', register: 'neutral' }], persona: persona('whisper') }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'persona.prepare', persona_id: 'Bad Id', design_prompt: 'calm' }), 'bad_request'],
    [JSON.stringify({ id: 'x', cmd: 'persona.prepare', persona_id: 'velvet', design_prompt: 'a'.repeat(401) }), 'bad_request'],
  ])('rejects bad line %# and never echoes content', async (line, code) => {
    const { session } = start({}, false)
    session.raw(line)
    const error = await session.waitFor((e) => e.ok === false || e.event === 'error')
    expect(error.code).toBe(code)
    expect(JSON.stringify(error)).not.toContain('aaaa')
  })
})

describe.skipIf(notDarwin)('listening', () => {
  it('apple: SpeechTranscriber without a glossary, DictationTranscriber with one; partial then final', async () => {
    const { session } = start({ OMNIS_VOICE_FAKE_TRANSCRIPT: 'send it to Priya' }, false)
    const plain = session.send({ cmd: 'listen.start', engine: 'apple', locale: 'en-US', glossary: [] })
    expect(await session.reply(plain)).toMatchObject({ ok: true, module: 'speech' })
    await session.waitFor((e) => e.event === 'listen.partial' && e.id === plain)
    const stop = session.send({ cmd: 'listen.stop' })
    await session.reply(stop)
    const final = await session.waitFor((e) => e.event === 'listen.final' && e.id === plain)
    expect(final).toMatchObject({ text: 'send it to Priya', engine: 'apple' })
    expect(typeof final.ms).toBe('number')
    expect(session.of('listen.partial', plain)[0]).toMatchObject({ text: 'send' })

    const withGlossary = session.send({ cmd: 'listen.start', engine: 'apple', locale: 'en-US', glossary: ['Priya'] })
    expect(await session.reply(withGlossary)).toMatchObject({ ok: true, module: 'dictation' })
  })

  it('reports stt_assets_missing and does not install anything on listen.start', async () => {
    const { session } = start({ OMNIS_VOICE_FAKE_ASSETS: 'missing' }, false)
    const id = session.send({ cmd: 'listen.start', engine: 'apple', locale: 'en-US', glossary: [] })
    const error = await session.reply(id)
    expect(error).toMatchObject({ ok: false, code: 'stt_assets_missing' })
    expect(session.of('models.progress')).toHaveLength(0)
  })

  it('listen.stop without a session is an error', async () => {
    const { session } = start({}, false)
    const error = await session.reply(session.send({ cmd: 'listen.stop' }))
    expect(error).toMatchObject({ ok: false, code: 'not_listening' })
  })

  it('parakeet: buffers 16 kHz PCM and sends it to the sidecar on listen.stop', async () => {
    const { session, log } = start()
    await ready(session)
    const id = session.send({ cmd: 'listen.start', engine: 'parakeet', locale: 'en-US', glossary: ['Priya'] })
    await session.reply(id)
    await new Promise((r) => setTimeout(r, 600)) // let the fixture be consumed
    await session.reply(session.send({ cmd: 'listen.stop' }))
    const final = await session.waitFor((e) => e.event === 'listen.final' && e.id === id)
    expect(final.engine).toBe('parakeet')
    const heard = Number(String(final.text).replace('parakeet heard ', ''))
    expect(heard).toBeGreaterThanOrEqual(30_000) // about one second of 16 kHz 16-bit mono
    expect(heard).toBeLessThanOrEqual(34_000)
    expect(logEntries(log).some((e) => e.cmd === 'transcribe')).toBe(true)
  })

  it('parakeet without a sidecar reports sidecar_unavailable', async () => {
    const { session } = start({}, false)
    const id = session.send({ cmd: 'listen.start', engine: 'parakeet', locale: 'en-US', glossary: [] })
    await session.reply(id)
    await session.reply(session.send({ cmd: 'listen.stop' }))
    const error = await session.waitFor((e) => e.event === 'error' && e.id === id)
    expect(error.code).toBe('sidecar_unavailable')
  })

  it('emits speech.detected for the loud fixture', async () => {
    const { session } = start({}, false)
    const id = session.send({ cmd: 'listen.start', engine: 'apple', locale: 'en-US', glossary: [] })
    await session.reply(id)
    expect(await session.waitFor((e) => e.event === 'speech.detected' && e.id === id)).toBeTruthy()
  })
})

describe.skipIf(notDarwin)('speaking', () => {
  it('plays segments in order; neutral goes native, persona goes to the sidecar; neutral text never reaches it', async () => {
    const { session, log } = start()
    await ready(session)
    const id = session.send({
      cmd: 'speak',
      segments: [
        { text: 'Send two hundred dollars to account 4417?', register: 'neutral' },
        { text: 'Sure, give me a second.', register: 'persona' },
        { text: '/Users/me/secret.txt', register: 'neutral' },
      ],
      persona: persona('designed', { ref_voice: '/fake/ref.wav' }),
      native_voice: 'fake.voice.alpha',
      volume: 0.8,
    })
    expect((await session.reply(id)).ok).toBe(true)
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(session.of('speak.started', id)).toHaveLength(1)
    const segments = session.of('speak.segment', id)
    expect(segments.map((s) => [s.index, s.engine])).toEqual([[0, 'native'], [1, 'designed'], [2, 'native']])
    expect(segments.every((s) => typeof s.ttfa_ms === 'number')).toBe(true)
    expect(segments.some((s) => 'fallback_reason' in s)).toBe(false)
    // Ordered playback: every block of segment N plays before any block of segment N+1.
    const order = session.of('fake.audio').map((e) => String(e.tag).split(':')[0])
    expect(order).toEqual([...order].sort())
    expect(new Set(order)).toEqual(new Set(['0', '1', '2']))
    // Neutral never reaches the sidecar.
    const synths = logEntries(log).filter((e) => e.cmd === 'synth')
    expect(synths.map((e) => e.text)).toEqual(['Sure, give me a second.'])
    expect(synths[0]).toMatchObject({ strategy: 'designed', ref_voice: '/fake/ref.wav' })
  })

  it('an all-neutral utterance sends nothing to the sidecar even when the persona strategy is designed', async () => {
    const { session, log } = start()
    await ready(session)
    const id = session.send({
      cmd: 'speak',
      segments: [{ text: 'Error: the file was not found.', register: 'neutral' }],
      persona: persona('designed', { ref_voice: '/fake/ref.wav' }),
      native_voice: '',
      volume: 1,
    })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(logEntries(log).filter((e) => e.cmd === 'synth')).toHaveLength(0)
    expect(session.of('speak.segment', id)[0]).toMatchObject({ engine: 'native' })
  })

  it('stop flushes playback within 50 ms and reports the job as interrupted', async () => {
    const { session } = start({}, false)
    const id = session.send({
      cmd: 'speak',
      segments: [{ text: 'word '.repeat(80), register: 'neutral' }],
      persona: persona('native'),
      native_voice: '',
      volume: 1,
    })
    await session.waitFor((e) => e.event === 'fake.audio')
    const t0 = performance.now()
    const stopId = session.send({ cmd: 'stop' })
    const reply = await session.reply(stopId)
    const replyAt = session.stamps[session.events.indexOf(reply)]!
    expect(replyAt - t0).toBeLessThan(50)
    const audioBefore = session.of('fake.audio').length
    await new Promise((r) => setTimeout(r, 400))
    expect(session.of('fake.audio').length).toBe(audioBefore)
    expect(session.of('speak.done', id)[0]).toMatchObject({ interrupted: true })
  })

  it('stop cancels pending sidecar synthesis', async () => {
    const { session, log } = start({ FAKE_SIDECAR_FIRST_PCM_MS: '300' })
    await ready(session)
    session.send({
      cmd: 'speak',
      segments: [{ text: 'a persona line', register: 'persona' }],
      persona: persona('kokoro'),
      native_voice: '',
      volume: 1,
    })
    await new Promise((r) => setTimeout(r, 50))
    await session.reply(session.send({ cmd: 'stop' }))
    await new Promise((r) => setTimeout(r, 600))
    expect(logEntries(log).some((e) => e.cmd === 'cancel')).toBe(true)
    expect(session.of('fake.audio')).toHaveLength(0)
    expect(session.of('speak.segment')).toHaveLength(0)
  })

  it('listen.start while speaking flushes playback first (barge-in)', async () => {
    const { session } = start({}, false)
    const speakId = session.send({
      cmd: 'speak',
      segments: [{ text: 'word '.repeat(80), register: 'neutral' }],
      persona: persona('native'),
      native_voice: '',
      volume: 1,
    })
    await session.waitFor((e) => e.event === 'fake.audio')
    const listenId = session.send({ cmd: 'listen.start', engine: 'apple', locale: 'en-US', glossary: [] })
    await session.reply(listenId)
    const done = session.events.findIndex((e) => e.event === 'speak.done' && e.id === speakId)
    const listenReply = session.events.findIndex((e) => e.id === listenId && e.ok === true)
    expect(done).toBeGreaterThanOrEqual(0)
    expect(done).toBeLessThan(listenReply)
    const audioAfterFlush = session.of('fake.audio').length
    await new Promise((r) => setTimeout(r, 300))
    expect(session.of('fake.audio').length).toBe(audioAfterFlush)
  })
})

describe.skipIf(notDarwin)('per-segment fallback', () => {
  const speakPersona = (session: VoiceSession, strategy: string, extra: Record<string, unknown> = {}) =>
    session.send({
      cmd: 'speak',
      segments: [{ text: 'A persona line.', register: 'persona' }],
      persona: persona(strategy, extra),
      native_voice: '',
      volume: 1,
    })

  it('no sidecar configured: native with sidecar_absent', async () => {
    const { session } = start({}, false)
    const id = speakPersona(session, 'designed', { ref_voice: '/fake/ref.wav' })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(session.of('speak.segment', id)[0]).toMatchObject({ index: 0, engine: 'native', fallback_reason: 'sidecar_absent' })
  })

  it('sidecar still starting: native with sidecar_not_ready', async () => {
    const { session } = start({ FAKE_SIDECAR_DELAY_MS: '3000' })
    const id = speakPersona(session, 'designed', { ref_voice: '/fake/ref.wav' })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(session.of('speak.segment', id)[0]).toMatchObject({ engine: 'native', fallback_reason: 'sidecar_not_ready' })
  })

  it('designed without a reference clip falls to kokoro with ref_voice_missing', async () => {
    const { session } = start()
    await ready(session)
    const id = speakPersona(session, 'designed')
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(session.of('speak.segment', id)[0]).toMatchObject({ engine: 'kokoro', fallback_reason: 'ref_voice_missing' })
  })

  it('a missing model falls to kokoro and reports the sidecar code', async () => {
    const { session } = start({ FAKE_SIDECAR_MODE: 'missing' })
    await ready(session)
    const id = speakPersona(session, 'designed', { ref_voice: '/fake/ref.wav' })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(session.of('speak.segment', id)[0]).toMatchObject({ engine: 'kokoro', fallback_reason: 'model_missing' })
  })

  it('time-to-first-audio over 450 ms falls back before any audio plays, down to native', async () => {
    const { session, log } = start({ FAKE_SIDECAR_FIRST_PCM_MS: '1500' })
    await ready(session)
    const id = speakPersona(session, 'designed', { ref_voice: '/fake/ref.wav' })
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id, 10_000)
    const segment = session.of('speak.segment', id)[0]!
    expect(segment).toMatchObject({ engine: 'native', fallback_reason: 'ttfa_exceeded' })
    // designed then kokoro were each tried and cancelled.
    const entries = logEntries(log)
    expect(entries.filter((e) => e.cmd === 'synth').map((e) => e.strategy)).toEqual(['designed', 'kokoro'])
    expect(entries.filter((e) => e.cmd === 'cancel')).toHaveLength(2)
    // None of the sidecar audio was played: every played block belongs to the native voice.
    expect(session.of('fake.audio').every((e) => String(e.tag).endsWith(':native'))).toBe(true)
  })

  it('a fast sidecar meets the budget and reports its engine with ttfa_ms', async () => {
    const { session } = start({ FAKE_SIDECAR_FIRST_PCM_MS: '40' })
    await ready(session)
    const id = speakPersona(session, 'kokoro')
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    const segment = session.of('speak.segment', id)[0]!
    expect(segment).toMatchObject({ engine: 'kokoro' })
    expect(segment.ttfa_ms as number).toBeGreaterThanOrEqual(30)
    expect(segment.ttfa_ms as number).toBeLessThan(450)
    expect('fallback_reason' in segment).toBe(false)
  })

  it('strategy native never touches the sidecar', async () => {
    const { session, log } = start()
    await ready(session)
    const id = speakPersona(session, 'native')
    await session.waitFor((e) => e.event === 'speak.done' && e.id === id)
    expect(logEntries(log).filter((e) => e.cmd === 'synth')).toHaveLength(0)
  })

  it('restarts the sidecar once after a crash, falls back for the segment, then reports failed', async () => {
    const { session, log } = start({ FAKE_SIDECAR_MODE: 'crash' })
    await ready(session)
    const first = speakPersona(session, 'kokoro')
    await session.waitFor((e) => e.event === 'speak.done' && e.id === first)
    expect(session.of('speak.segment', first)[0]).toMatchObject({ engine: 'native' })
    expect(session.of('speak.segment', first)[0]!.fallback_reason).toBeTruthy()
    expect(logEntries(log).filter((e) => 'started' in e)).toHaveLength(2)
    await ready(session) // the restarted sidecar answers status
    const second = speakPersona(session, 'kokoro')
    await session.waitFor((e) => e.event === 'speak.done' && e.id === second)
    await session.waitFor((e) => e.event === 'error' && e.code === 'sidecar_failed')
    const status = await session.reply(session.send({ cmd: 'status' }))
    expect(status.sidecar).toBe('failed')
    expect(logEntries(log).filter((e) => 'started' in e)).toHaveLength(2)
  })
})

describe.skipIf(notDarwin)('persona.prepare and models.install', () => {
  it('prepare forwards to the sidecar and returns ref_voice', async () => {
    const { session } = start()
    await ready(session)
    const id = session.send({ cmd: 'persona.prepare', persona_id: 'velvet', design_prompt: 'a low, warm, slow synthetic voice' })
    expect((await session.reply(id)).ok).toBe(true)
    await session.waitFor((e) => e.event === 'prepare.progress' && e.id === id)
    expect(await session.waitFor((e) => e.event === 'prepare.done' && e.id === id)).toMatchObject({ ref_voice: '/fake/velvet.wav' })
  })

  it('prepare surfaces a sidecar rejection as an error', async () => {
    const { session } = start()
    await ready(session)
    const id = session.send({ cmd: 'persona.prepare', persona_id: 'velvet', design_prompt: 'BAD prompt' })
    await session.reply(id)
    expect(await session.waitFor((e) => e.event === 'error' && e.id === id)).toMatchObject({ code: 'bad_prompt' })
  })

  it('prepare without a sidecar is an error', async () => {
    const { session } = start({}, false)
    const error = await session.reply(session.send({ cmd: 'persona.prepare', persona_id: 'velvet', design_prompt: 'calm' }))
    expect(error).toMatchObject({ ok: false, code: 'sidecar_absent' })
  })

  it('models.install runs the apple part locally and the rest in the sidecar, then reports done', async () => {
    const { session, log } = start()
    await ready(session)
    const id = session.send({ cmd: 'models.install', names: ['apple-stt', 'kokoro-82m'] })
    expect((await session.reply(id)).ok).toBe(true)
    const done = await session.waitFor((e) => e.event === 'models.done' && e.id === id)
    expect(done.models).toEqual({ 'kokoro-82m': 'installed' })
    expect(session.of('models.progress', id).map((e) => e.name).sort()).toEqual(['apple-stt', 'kokoro-82m'])
    expect(logEntries(log).filter((e) => e.cmd === 'install')).toHaveLength(1)
  })
})

describe.skipIf(notDarwin)('process lifetime', () => {
  it('closing stdin stops the helper and the sidecar it owns', async () => {
    const { session, log } = start()
    await ready(session)
    const pid = Number(logEntries(log).find((e) => 'started' in e)!.started)
    session.closeStdin()
    expect(await session.exited).toBe(0)
    await new Promise((r) => setTimeout(r, 300))
    expect(() => process.kill(pid, 0)).toThrow()
  })
})

describe.skipIf(notDarwin)('--record', () => {
  it('writes the fixture in fake mode and prints a result line', () => {
    const out = path.join(dir, 'recorded.wav')
    const stdout = execFileSync(binary, ['--record', out, '2'], { env: { PATH: '/usr/bin:/bin', OMNIS_VOICE_FAKE: '1', OMNIS_VOICE_FAKE_INPUT: wav } }).toString()
    expect(JSON.parse(stdout)).toEqual({ ok: true, path: out, seconds: 2 })
    expect(readFileSync(out).equals(readFileSync(wav))).toBe(true)
  })

  it('--transcribe prints a result line (fake mode answers without Speech assets)', () => {
    const stdout = execFileSync(binary, ['--transcribe', wav], { env: { PATH: '/usr/bin:/bin', OMNIS_VOICE_FAKE: '1', OMNIS_VOICE_FAKE_TRANSCRIPT: 'hello' } }).toString()
    expect(JSON.parse(stdout)).toEqual({ ok: true, text: 'hello', ms: 1 })
  })

  it('rejects bad arguments with exit 64', () => {
    expect(() => execFileSync(binary, ['--record', '/tmp/x.wav', '0'], { stdio: 'pipe' })).toThrow(/status 64|Command failed/)
    expect(() => execFileSync(binary, [], { stdio: 'pipe' })).toThrow()
  })
})
