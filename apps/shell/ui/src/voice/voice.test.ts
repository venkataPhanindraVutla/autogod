import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createVoiceClient } from './client'
import type { DataChannelLike, MicTrackLike, PeerConnectionLike } from './types'
import { VoiceOrb } from './VoiceOrb'

class FakeChannel implements DataChannelLike {
  readyState = 'open'
  sent: Array<Record<string, any>> = []
  onmessage: DataChannelLike['onmessage'] = null
  onopen: DataChannelLike['onopen'] = null
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  close() {
    this.readyState = 'closed'
  }
  emit(event: unknown) {
    this.onmessage?.({ data: JSON.stringify(event) })
  }
}

class FakePc implements PeerConnectionLike {
  channel = new FakeChannel()
  closed = false
  remote: string | null = null
  ontrack: PeerConnectionLike['ontrack'] = null
  createDataChannel() {
    return this.channel
  }
  addTrack() {}
  async createOffer() {
    return { type: 'offer', sdp: 'v=0 offer' }
  }
  async setLocalDescription() {}
  async setRemoteDescription(d: { sdp: string }) {
    this.remote = d.sdp
  }
  close() {
    this.closed = true
  }
}

const flush = () => new Promise((r) => setTimeout(r, 0))

function rig(replies: Record<string, (params: any) => unknown> = {}) {
  const pcs: FakePc[] = []
  const calls: Array<{ method: string; params: any }> = []
  const fetches: Array<{ url: string; auth: string; body: string }> = []
  const track: MicTrackLike & { stopped: boolean } = { enabled: true, stopped: false, stop() { this.stopped = true } }
  const states: string[] = []
  let sessions = 0
  const client = createVoiceClient({
    ipc: async (method, params) => {
      calls.push({ method, params })
      if (replies[method]) return replies[method]!(params)
      if (method === 'voice.session') {
        sessions += 1
        return { action: 'new', session_id: `s${sessions}`, client_secret: 'ek_test', calls_url: 'https://rt.test/calls' }
      }
      return { ok: true, message: 'Cancelled.' }
    },
    createPeerConnection: () => {
      const pc = new FakePc()
      pcs.push(pc)
      return pc
    },
    getUserMedia: async () => ({ getAudioTracks: () => [track] }),
    fetchImpl: async (url, init) => {
      fetches.push({ url, auth: init.headers.Authorization!, body: init.body })
      return { ok: true, status: 200, text: async () => 'v=0 answer' }
    },
    onState: (s) => states.push(s),
  })
  return { client, pcs, calls, fetches, track, states }
}

describe('T-301 voice UI client (fakes, no audio device, no network)', () => {
  it('opens WebRTC with the ephemeral secret and captures the mic only while push-to-talk is held', async () => {
    const r = rig()
    await r.client.pressTalk()
    expect(r.fetches).toEqual([{ url: 'https://rt.test/calls', auth: 'Bearer ek_test', body: 'v=0 offer' }])
    expect(r.pcs[0]!.remote).toBe('v=0 answer')
    expect(r.track.enabled).toBe(true)
    expect(r.client.state).toBe('listening')
    r.client.releaseTalk()
    expect(r.track.enabled).toBe(false)
    expect(r.client.state).toBe('thinking')
    r.client.setSessionOpen(true)
    expect(r.track.enabled).toBe(true)
    r.client.setSessionOpen(false)
    expect(r.track.enabled).toBe(false)
  })

  it('orb states follow the data channel: listening, thinking, speaking, idle', async () => {
    const r = rig()
    await r.client.pressTalk()
    const ch = r.pcs[0]!.channel
    ch.emit({ type: 'input_audio_buffer.speech_started' })
    ch.emit({ type: 'response.created' })
    ch.emit({ type: 'output_audio_buffer.started' })
    ch.emit({ type: 'output_audio_buffer.stopped' })
    expect(r.states).toEqual(['listening', 'thinking', 'speaking', 'idle'])
  })

  it('relays only the three tools to IPC and returns the result on the data channel', async () => {
    const r = rig({ 'voice.tool_call': (p) => ({ ok: true, message: `ran ${p.tool}`, task_id: 't1' }) })
    await r.client.pressTalk()
    const ch = r.pcs[0]!.channel
    const call = (name: string, id: string, args: unknown) => ({ type: 'response.done', response: { output: [{ type: 'function_call', name, call_id: id, arguments: JSON.stringify(args) }] } })
    ch.emit(call('delegate', 'c1', { task_text: 'tile windows' }))
    ch.emit(call('run_shell', 'c2', { command: 'ls' }))
    ch.emit(call('delegate', 'c1', { task_text: 'tile windows' })) // duplicate call id is ignored
    await flush()
    const relayed = r.calls.filter((c) => c.method === 'voice.tool_call')
    expect(relayed).toEqual([{ method: 'voice.tool_call', params: { tool: 'delegate', task_text: 'tile windows' } }])
    const outputs = ch.sent.filter((e) => e.type === 'conversation.item.create')
    expect(outputs.map((e) => e.item.call_id).sort()).toEqual(['c1', 'c2'])
    expect(JSON.parse(outputs.find((e) => e.item.call_id === 'c2')!.item.output).ok).toBe(false)
    expect(ch.sent.some((e) => e.type === 'response.create')).toBe(true)
  })

  it('a model function_call named approve is refused by the relay and never reaches IPC', async () => {
    const r = rig()
    await r.client.pressTalk()
    const ch = r.pcs[0]!.channel
    ch.emit({ type: 'response.done', response: { output: [{ type: 'function_call', name: 'approve', call_id: 'a1', arguments: JSON.stringify({ transcript: 'yes' }) }] } })
    await flush()
    expect(r.calls.filter((c) => c.method === 'voice.tool_call')).toHaveLength(0)
    const out = ch.sent.find((e) => e.type === 'conversation.item.create')
    expect(JSON.parse(out!.item.output).ok).toBe(false)
  })

  it('Cancel stops speech and the task: a spoken stop clears playback and calls cancel', async () => {
    const r = rig()
    await r.client.pressTalk()
    const ch = r.pcs[0]!.channel
    ch.emit({ type: 'output_audio_buffer.started' })
    ch.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'Stop.' })
    await flush()
    expect(ch.sent.map((e) => e.type)).toEqual(expect.arrayContaining(['response.cancel', 'output_audio_buffer.clear']))
    expect(r.calls.find((c) => c.method === 'voice.tool_call')?.params).toEqual({ tool: 'cancel' })
    expect(r.client.state).toBe('idle')
  })

  it('a spoken yes after a tier-2 read-back goes to approve; without a pending read-back it is not sent', async () => {
    const r = rig({ 'voice.tool_call': () => ({ ok: true, message: 'Approved.' }) })
    await r.client.pressTalk()
    const ch = r.pcs[0]!.channel
    ch.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'yes' })
    await flush()
    expect(r.calls.filter((c) => c.method === 'voice.tool_call')).toHaveLength(0)
    r.client.handleNarration({ task_id: 't1', awaiting_voice_approval: true, segments: [{ kind: 'path', text: 'comms.message.send | recipients: amy@example.com', register: 'neutral' }] })
    expect(JSON.stringify(ch.sent.at(-1))).toContain('recipients: amy@example.com')
    ch.emit({ type: 'conversation.item.input_audio_transcription.completed', transcript: 'yes' })
    await flush()
    expect(r.calls.filter((c) => c.method === 'voice.tool_call').map((c) => c.params)).toEqual([{ tool: 'approve', transcript: 'yes' }])
  })

  it('Persona switch: a live update goes over the channel; a voice change mints a new session at the next turn boundary', async () => {
    const r = rig({
      'voice.session': (() => {
        let n = 0
        return (p: any) => {
          n += 1
          if (n === 1) return { action: 'new', session_id: 's1', client_secret: 'ek1', calls_url: 'https://rt.test/calls' }
          if (n === 2) return { action: 'update', session_update: { type: 'session.update', session: { instructions: 'x' } } }
          expect(p.previous_session_id).toBe('s1')
          return { action: 'new', session_id: 's2', client_secret: 'ek2', calls_url: 'https://rt.test/calls' }
        }
      })(),
    })
    await r.client.pressTalk()
    const first = r.pcs[0]!
    first.channel.emit({ type: 'response.created' }) // mid-turn
    r.client.requestReconfigure()
    await flush()
    expect(r.calls.filter((c) => c.method === 'voice.session')).toHaveLength(1) // waits for the boundary
    first.channel.emit({ type: 'output_audio_buffer.stopped' })
    await flush()
    expect(first.channel.sent.at(-1)).toMatchObject({ type: 'session.update' })
    r.client.requestReconfigure()
    await flush()
    expect(r.pcs).toHaveLength(2)
    expect(first.closed).toBe(true)
    expect(r.client.sessionId).toBe('s2')
    expect(r.fetches.map((f) => f.auth)).toEqual(['Bearer ek1', 'Bearer ek2'])
  })

  it('shows an error and keeps the text bar when Realtime is unavailable', async () => {
    const errors: string[] = []
    const client = createVoiceClient({
      ipc: async () => {
        throw new Error('E_UNSUPPORTED')
      },
      createPeerConnection: () => new FakePc(),
      getUserMedia: async () => ({ getAudioTracks: () => [] }),
      onError: (m) => errors.push(m),
    })
    await client.pressTalk()
    expect(errors[0]).toContain('text bar')
    expect(client.state).toBe('idle')
  })

  it('the orb renders each state', () => {
    for (const state of ['idle', 'listening', 'thinking', 'speaking'] as const) {
      expect(renderToStaticMarkup(createElement(VoiceOrb, { state }))).toContain(`data-voice-state="${state}"`)
    }
  })

  it('the voice folder holds no API key, no model name and no harness import', () => {
    for (const name of readdirSync(import.meta.dirname).filter((n) => /\.tsx?$/.test(n) && !n.endsWith('.test.ts'))) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/sk-[A-Za-z0-9]|gpt-|OPENAI|from\s+['"][^'"]*harness/)
    }
  })
})
