import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { asTaskEvent } from './ipc/tauriBridge'
import { toView, emptyLive } from './ipc/liveState'
import { handleCommandSubmit, Shell } from './panels/Shell'
import { created } from './testing/events'
import { createFakeBridge } from './testing/fakeBridge'

describe('T-305 host hooks for T-301', () => {
  it('renders the voice node passed to Shell', () => {
    const html = renderToStaticMarkup(createElement(Shell, { view: toView(emptyLive), theme: 'light', voice: createElement('i', { id: 'v' }) }))
    expect(html).toContain('<i id="v"></i>')
  })

  it('the bridge delivers push-to-talk press and release in order', async () => {
    const fake = createFakeBridge()
    const seen: string[] = []
    const off = await fake.bridge.onPushToTalk((phase) => seen.push(phase))
    fake.press('press')
    fake.press('release')
    off()
    fake.press('press')
    expect(seen).toEqual(['press', 'release'])
  })

  it('asTaskEvent keeps task events and drops everything else', () => {
    expect(asTaskEvent(created('t1'))).not.toBeNull()
    expect(asTaskEvent({ type: 'voice.session', payload: { task_id: 't' } })).toBeNull()
    expect(asTaskEvent({ type: 'task.created', payload: {} })).toBeNull()
    expect(asTaskEvent('nope')).toBeNull()
  })

  it('a blank command is not submitted and text is trimmed', () => {
    const sent: string[] = []
    const actions = { submit: (t: string) => void sent.push(t), confirm() {}, reject() {}, resumeHuman() {}, cancel() {} }
    expect(handleCommandSubmit('   ', actions)).toBe(false)
    expect(handleCommandSubmit('  hello  ', actions)).toBe(true)
    expect(sent).toEqual(['hello'])
  })

  it('ADR-0013: with a running task chosen, the command is a note for it, not a new task', () => {
    const sent: string[] = []
    const notes: Array<[string, string]> = []
    const actions = { submit: (t: string) => void sent.push(t), confirm() {}, reject() {}, resumeHuman() {}, cancel() {}, steer: (id: string, t: string) => void notes.push([id, t]) }
    expect(handleCommandSubmit(' only the pdfs ', actions, 't1')).toBe(true)
    expect(handleCommandSubmit('new request', actions, null)).toBe(true)
    expect(notes).toEqual([['t1', 'only the pdfs']])
    expect(sent).toEqual(['new request'])
  })
})

describe('T-305 voice wiring', () => {
  it('a push-to-talk press and release reach the voice client', async () => {
    const { pushToTalkHandler, narrationHandler } = await import('./host/VoiceHost')
    const calls: string[] = []
    const client = {
      pressTalk: async () => void calls.push('press'),
      releaseTalk: () => void calls.push('release'),
      handleNarration: (p: { task_id: string }) => void calls.push(`narrate:${p.task_id}`),
    }
    const fake = createFakeBridge()
    await fake.bridge.onPushToTalk(pushToTalkHandler(client))
    await fake.bridge.onVoiceNarration(narrationHandler(client as never))
    fake.press('press')
    fake.press('release')
    fake.narrate({ task_id: 't1', segments: [], awaiting_voice_approval: false })
    expect(calls).toEqual(['press', 'release', 'narrate:t1'])
  })

  it('a real voice client asks the daemon for a session on press', async () => {
    const { pushToTalkHandler } = await import('./host/VoiceHost')
    const { createVoiceClient } = await import('./voice')
    const methods: string[] = []
    const client = createVoiceClient({
      ipc: async (method) => {
        methods.push(method)
        throw new Error('offline')
      },
      createPeerConnection: () => {
        throw new Error('unused')
      },
      getUserMedia: async () => ({ getAudioTracks: () => [] }),
      onError: () => {},
    })
    pushToTalkHandler(client)('press')
    await new Promise((r) => setTimeout(r, 0))
    expect(methods).toEqual(['voice.session'])
  })
})
