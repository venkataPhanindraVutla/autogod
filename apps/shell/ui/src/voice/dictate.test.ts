import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDictateVoiceClient } from './dictateClient'
import { FINAL_TIMEOUT_MS, NO_TEXT } from './listenControl'
import { createShellController } from '../ipc/controller'
import { created, event } from '../testing/events'
import { createFakeBridge } from '../testing/fakeBridge'
import type { HelperMessage, LocalConfig, VoiceIo } from './types'

const tick = () => new Promise((r) => setTimeout(r, 0))
const settle = async () => {
  for (let i = 0; i < 6; i += 1) await tick()
}

const CONFIG: LocalConfig = {
  mode: 'voice',
  glossary: ['Omnis'],
  stt_engine: 'parakeet',
  native_voice: '',
  persona: { id: 'velvet', strategy: 'designed', speed: 1 },
  design_prompt: 'x',
  design_prompt_hash: 'h',
}

/**
 * A fake helper link: records every command, lets the test emit helper events. Like the real helper it answers
 * listen commands; `refuse` makes it answer one with `ok: false` and that code.
 */
function fakeIo(refuse: Record<string, string> = {}) {
  const sent: Array<Record<string, any>> = []
  const handlers = new Set<(m: HelperMessage) => void>()
  const io: VoiceIo = {
    async send(command) {
      const cmd = command as Record<string, any>
      sent.push(cmd)
      if (cmd.cmd === 'listen.start' || cmd.cmd === 'listen.stop') {
        const code = refuse[cmd.cmd]
        const reply: HelperMessage = code ? { id: cmd.id, ok: false, code, message: code } : { id: cmd.id, ok: true }
        setTimeout(() => handlers.forEach((h) => h(reply)), 0)
      }
    },
    async onEvent(handler) {
      handlers.add(handler)
      return () => void handlers.delete(handler)
    },
  }
  return { io, sent, emit: (m: HelperMessage) => handlers.forEach((h) => h(m)), cmds: () => sent.map((c) => c.cmd) }
}

/** The dictate client wired to the real shell controller on a fake daemon bridge. */
async function rig(options: { question?: boolean; refuse?: Record<string, string> } = {}) {
  const h = fakeIo(options.refuse)
  const fake = createFakeBridge({
    'task.list': () => ({ tasks: [] }),
    'task.submit': () => ({ task_id: 't1' }),
    'task.answer': () => ({ task_id: 't1', state: 'planning' }),
    'voice.local_config': () => CONFIG,
    'voice.tool_call': () => ({ ok: true, message: 'Cancelled.' }),
  })
  const controller = createShellController(fake.bridge)
  await controller.start()
  if (options.question) {
    fake.emit(created('t1'))
    fake.emit(event('task.needs_input', { task_id: 't1', question: 'Which folder?' }))
  }
  const states: string[] = []
  const errors: string[] = []
  const client = createDictateVoiceClient({
    ipc: (method, params) => fake.bridge.call(method as never, params as never),
    io: h.io,
    settings: () => ({ mode: 'dictate', stt_engine: 'parakeet', native_voice: '', strategy: 'designed' }),
    submit: controller.actions.submit,
    onState: (s) => states.push(s),
    onError: (m) => errors.push(m),
  })
  const methods = () => fake.calls.map((c) => c.method)
  return { client, h, fake, states, errors, methods }
}

describe('T-028 dictate voice client', () => {
  it('press flushes playback then listens with the configured engine and glossary', async () => {
    const r = await rig()
    await r.client.pressTalk()
    expect(r.h.cmds()).toEqual(['stop', 'listen.start'])
    expect(r.h.sent[1]).toMatchObject({ engine: 'parakeet', glossary: ['Omnis'] })
    // The helper uses the Mac's language when none is sent; a forced en-US hurt en-IN speakers.
    expect(r.h.sent[1]).not.toHaveProperty('locale')
    expect(r.client.state).toBe('listening')
  })

  it('the final transcript becomes task.submit with source voice, and the orb goes listening, thinking, idle', async () => {
    const r = await rig()
    await r.client.pressTalk()
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: '  empty the trash  ' })
    await settle()
    expect(r.fake.calls.at(-1)).toEqual({ method: 'task.submit', params: { text: 'empty the trash', source: 'voice' } })
    expect(r.states).toEqual(['listening', 'thinking', 'idle'])
    expect(r.errors).toEqual([])
  })

  it('answers the pending question with task.answer instead of starting a task', async () => {
    const r = await rig({ question: true })
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'Downloads' })
    await settle()
    expect(r.fake.calls.at(-1)).toEqual({ method: 'task.answer', params: { task_id: 't1', text: 'Downloads' } })
    expect(r.methods()).not.toContain('task.submit')
  })

  it('an empty transcript makes no call and returns to idle', async () => {
    const r = await rig()
    await r.client.pressTalk()
    const before = r.methods().length
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: '   ' })
    await settle()
    expect(r.methods().length).toBe(before)
    expect(r.client.state).toBe('idle')
  })

  it('a transcript that arrives after stop is dropped, not submitted', async () => {
    const r = await rig()
    await r.client.pressTalk()
    r.client.releaseTalk()
    await r.client.stop()
    r.h.emit({ event: 'listen.final', text: 'delete the old folder' })
    await settle()
    expect(r.methods()).not.toContain('task.submit')
    expect(r.client.state).toBe('idle')
  })

  it('the stop phrase flushes, cancels the task and submits nothing', async () => {
    const r = await rig()
    await r.client.pressTalk()
    r.h.emit({ event: 'listen.final', text: 'Okay, stop.' })
    await settle()
    expect(r.h.cmds().at(-1)).toBe('stop')
    expect(r.fake.calls.at(-1)).toEqual({ method: 'voice.tool_call', params: { tool: 'cancel' } })
    expect(r.methods()).not.toContain('task.submit')
    expect(r.client.state).toBe('idle')
  })

  it('a submit that throws goes to onError and back to idle', async () => {
    const h = fakeIo()
    const errors: string[] = []
    const client = createDictateVoiceClient({
      ipc: async () => CONFIG,
      io: h.io,
      submit: () => Promise.reject(new Error('nope')),
      onError: (m) => errors.push(m),
    })
    await client.pressTalk()
    client.releaseTalk()
    h.emit({ event: 'listen.final', text: 'hello' })
    await settle()
    expect(errors).toEqual(['nope'])
    expect(client.state).toBe('idle')
  })

  it('reads narration aloud on the Mac, but never calls voice.turn or approves anything', async () => {
    const r = await rig()
    await r.client.pressTalk()
    r.client.releaseTalk()
    r.h.emit({ event: 'listen.final', text: 'yes, approve it' })
    r.client.handleNarration({ task_id: 't1', segments: [{ kind: 'plain', text: 'Your battery is at 82%.', register: 'persona' }], awaiting_voice_approval: true })
    await settle()
    r.h.emit({ event: 'listen.final', text: 'yes' })
    await settle()
    const spoken = r.h.sent.filter((c) => c.cmd === 'speak')
    expect(spoken).toHaveLength(1)
    expect(spoken[0]).toMatchObject({ segments: [{ text: 'Your battery is at 82%.', register: 'persona' }], native_voice: '' })
    expect(r.methods()).not.toContain('voice.turn')
    expect(r.fake.calls.filter((c) => c.method === 'voice.tool_call')).toEqual([])
    // A spoken "yes" after a read-back is just more dictation: two submits, no approval.
    expect(r.methods().filter((m) => m === 'task.submit')).toHaveLength(2)
  })
})

describe('a helper that refuses or never answers (the stuck "Thinking" bug)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('a refused listen.start shows a plain reason and goes back to idle, never to thinking', async () => {
    const r = await rig({ refuse: { 'listen.start': 'audio_unavailable' } })
    await r.client.pressTalk()
    r.client.releaseTalk()
    await settle()
    expect(r.errors).toEqual([expect.stringContaining('The microphone could not start')])
    expect(r.states).not.toContain('thinking')
    expect(r.client.state).toBe('idle')
  })

  it('a refused listen.stop ends the listen with a message', async () => {
    const r = await rig({ refuse: { 'listen.stop': 'not_listening' } })
    await r.client.pressTalk()
    r.client.releaseTalk()
    await settle()
    expect(r.errors).toEqual(['The voice engine had already stopped listening.'])
    expect(r.client.state).toBe('idle')
  })

  it('no text after an accepted stop: gives up with a message instead of thinking forever', async () => {
    const r = await rig()
    await r.client.pressTalk()
    vi.useFakeTimers()
    r.client.releaseTalk()
    await vi.advanceTimersByTimeAsync(10)
    expect(r.client.state).toBe('thinking')
    await vi.advanceTimersByTimeAsync(FINAL_TIMEOUT_MS)
    expect(r.errors).toEqual([NO_TEXT])
    expect(r.client.state).toBe('idle')
    expect(r.methods()).not.toContain('task.submit')
  })

  it('a final that arrives in time disarms the give-up timer', async () => {
    const r = await rig()
    await r.client.pressTalk()
    vi.useFakeTimers()
    r.client.releaseTalk()
    await vi.advanceTimersByTimeAsync(10)
    r.h.emit({ event: 'listen.final', text: 'empty the trash' })
    await vi.advanceTimersByTimeAsync(FINAL_TIMEOUT_MS + 10)
    expect(r.errors).toEqual([])
    expect(r.methods()).toContain('task.submit')
  })

  it('released while listen.start was on its way: the stop is still sent once it starts', async () => {
    const r = await rig()
    const pressed = r.client.pressTalk()
    while (!r.h.cmds().includes('listen.start')) await tick()
    r.client.releaseTalk()
    await pressed
    await settle()
    expect(r.h.cmds()).toEqual(['stop', 'listen.start', 'listen.stop'])
    expect(r.client.state).toBe('thinking')
  })
})

