import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { asTaskEvent } from './ipc/tauriBridge'
import { toView, emptyLive } from './ipc/liveState'
import { handleCommandSubmit, Shell } from './panels/Shell'
import { created } from './testing/events'
import { createFakeBridge } from './testing/fakeBridge'

describe('T-305 host hooks for T-301', () => {
  it('renders the voice mount slot and its content', () => {
    const html = renderToStaticMarkup(createElement(Shell, { view: toView(emptyLive), theme: 'light', voiceSlot: createElement('i', { id: 'v' }) }))
    expect(html).toContain('id="voice-mount"')
    expect(html).toContain('<i id="v"></i>')
    expect(renderToStaticMarkup(createElement(Shell, { view: toView(emptyLive), theme: 'light' }))).toContain('id="voice-mount"')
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
})
