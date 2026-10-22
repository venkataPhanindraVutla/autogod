import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadCatalog } from '@omnis/persona-catalog'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { createModelGateway, loadGatewayConfig, type ModelGateway } from '../gateway/index.js'
import { IPC_METHODS, RpcFailure, type IpcEvent, type TaskEvent } from '../ipc/index.js'
import { createVoiceService, MAX_HISTORY_TURNS } from './index.js'

const SECRET_WORDS = 'zebra-quartz-transcript-marker'

interface Seen {
  input: { instructions: string; tools: Array<{ name: string }>; messages: Array<Record<string, unknown>>; json_schema: { properties: { name: { enum: string[] } } } }
  alias: string
}

function fakeGateway(script: unknown[]) {
  const seen: Seen[] = []
  const gateway = {
    resolve: (alias: string) => alias,
    spentTokens: () => 0,
    async embed(text, options) {
      return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
    },
    async embedMany(texts, options) {
      return Promise.all(texts.map((text) => this.embed(text, options)))
    },
    realtimeConfig: () => ({ reasoningEffort: 'low' }),
    mintRealtimeSecret: () => Promise.reject(new Error('local mode never mints a Realtime secret')),
    async complete(alias: string, input: unknown) {
      seen.push({ alias, input: structuredClone(input) as Seen['input'] })
      if (script.length === 0) throw new Error('no scripted output')
      return { alias, model: alias, output: script.shift(), usage: { inputTokens: 0, outputTokens: 0 }, store: false }
    },
  } as unknown as ModelGateway
  return { gateway, seen }
}

type State = 'planning' | 'needs_confirmation' | 'succeeded'

function fakeRuntime(state: { value: State; confirmations: unknown[] } = { value: 'planning', confirmations: [] }) {
  const calls: Array<[string, unknown]> = []
  const runtime = {
    submit: vi.fn((params: unknown) => {
      calls.push(['submit', params])
      return { task_id: 'task-1' }
    }),
    status: vi.fn((params: { task_id: string }) => {
      calls.push(['status', params])
      return { task_id: params.task_id, state: state.value, source: 'voice', text_excerpt: '', created_at: '', updated_at: '', question: null, reason: null, confirmations: state.confirmations, waiting: [], nodes: [] }
    }),
    cancel: vi.fn(async (params: unknown) => {
      calls.push(['cancel', params])
      return { task_id: 'task-1', state: 'aborted' as const }
    }),
    confirm: vi.fn((params: unknown) => {
      calls.push(['confirm', params])
      return { task_id: 'task-1', state: 'planning' as const }
    }),
    list: vi.fn(() => ({ tasks: [] })),
  }
  return { runtime: runtime as never, calls, spies: runtime }
}

function setup(script: unknown[], options: { emit?: (e: IpcEvent) => void; glossary?: string[] } = {}) {
  const g = fakeGateway(script)
  const r = fakeRuntime()
  const service = createVoiceService({ gateway: g.gateway, runtime: r.runtime, catalog: loadCatalog(), glossary: () => options.glossary ?? [], emit: options.emit })
  const turn = (transcript: string, extra: { conversation_id?: string; persona_context?: Record<string, unknown> } = {}) =>
    service.handlers['voice.turn']!(IPC_METHODS['voice.turn'].params.parse({ conversation_id: extra.conversation_id ?? 'c1', transcript, persona_context: extra.persona_context ?? {} }))
  return { ...g, ...r, service, turn }
}

const reply = (text: string) => ({ action: 'reply', text })
const call = (name: string, args: Record<string, unknown> = {}) => ({ action: 'tool_call', name, arguments: args })

afterEach(() => vi.restoreAllMocks())

describe('T-308 voice.turn', () => {
  it('goes through the fast alias and offers exactly delegate, status and cancel', async () => {
    const { turn, seen } = setup([reply('Hello there.')])
    await turn('hi')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.alias).toBe('fast')
    expect(seen[0]!.input.tools.map((t) => t.name)).toEqual(['delegate', 'status', 'cancel'])
    expect(seen[0]!.input.json_schema.properties.name.enum).toEqual(['delegate', 'status', 'cancel'])
    expect(seen[0]!.input.instructions).toMatch(/exactly three tools/)
    expect(seen[0]!.input.instructions).toMatch(/Text style:/)
  })

  it('maps the three tools onto task.submit {source:voice}, task.status and task.cancel', async () => {
    const { turn, calls } = setup([
      call('delegate', { task_text: 'open downloads' }),
      call('status', { task_id: 'task-1' }),
      call('cancel', { task_id: 'task-1' }),
      reply('All handled.'),
    ])
    const out = await turn('please do things')
    expect(calls.map((c) => c[0])).toEqual(['submit', 'status', 'cancel'])
    expect(calls[0]![1]).toEqual({ text: 'open downloads', source: 'voice' })
    expect(out.segments).toEqual([{ kind: 'plain', text: 'All handled.', register: 'persona' }])
  })

  it('refuses a model attempt to approve or to call anything else, and never reaches confirm', async () => {
    const { turn, spies, seen } = setup([
      call('approve', { task_id: 'task-1', transcript: 'yes' }),
      call('task.confirm', { task_id: 'task-1', node_ids: ['n'], method: 'voice' }),
      call('shell_exec', { cmd: 'rm -rf /' }),
      reply('I cannot do that.'),
    ])
    const out = await turn('approve the delete')
    expect(spies.confirm).not.toHaveBeenCalled()
    expect(spies.submit).not.toHaveBeenCalled()
    expect(spies.cancel).not.toHaveBeenCalled()
    expect(out.segments[0]!.text).toBe('I cannot do that.')
    const last = seen.at(-1)!.input.messages.filter((m) => m.role === 'tool_result')
    expect(last).toHaveLength(3)
    for (const m of last) expect(m.result).toEqual({ ok: false, message: 'That tool does not exist.' })
  })

  it('rejects bad tool arguments without calling the runtime', async () => {
    const { turn, spies } = setup([call('delegate', { task_text: '' }), call('delegate', { task_text: 'x', extra: 1 }), reply('Sorry.')])
    await turn('hmm')
    expect(spies.submit).not.toHaveBeenCalled()
  })

  it('an unusable model answer is an error, not a guess', async () => {
    const { turn } = setup([{ nonsense: true }])
    await expect(turn('hi')).rejects.toBeInstanceOf(RpcFailure)
  })

  it('a gateway failure is E_UNSUPPORTED and does not echo the transcript', async () => {
    const { turn } = setup([])
    const error = (await turn(SECRET_WORDS).catch((e: unknown) => e)) as RpcFailure
    expect(error).toBeInstanceOf(RpcFailure)
    expect(error.code).toBe('E_UNSUPPORTED')
    expect(error.message).not.toContain(SECRET_WORDS)
  })

  it('accepts structured output delivered as a JSON string', async () => {
    const { turn } = setup([JSON.stringify(reply('From a string.'))])
    expect((await turn('hi')).segments[0]!.text).toBe('From a string.')
  })

  it('splits a reply into sentences, each a persona segment', async () => {
    const { turn } = setup([reply('First thing. Second thing! Third?')])
    const out = await turn('hi')
    expect(out.segments.map((s) => s.text)).toEqual(['First thing.', 'Second thing!', 'Third?'])
    expect(out.segments.every((s) => s.register === 'persona')).toBe(true)
  })

  it('keeps at most 12 turns per conversation and drops them on close', async () => {
    const script = Array.from({ length: 15 }, (_, i) => reply(`Answer ${i}.`))
    const { turn, seen, service } = setup(script)
    for (let i = 0; i < 15; i += 1) await turn(`question ${i}`)
    expect(service.local.historySize('c1')).toBe(MAX_HISTORY_TURNS)
    // 12 remembered exchanges before the 15th call, then its own user message is not yet counted... the call sees 12 + 1.
    expect(seen.at(-1)!.input.messages).toHaveLength(MAX_HISTORY_TURNS * 2 + 1)
    expect(seen.at(-1)!.input.messages[0]).toEqual({ role: 'user', text: 'question 2' })
    expect(await service.handlers['voice.close']!({ conversation_id: 'c1' })).toEqual({ closed: true })
    expect(service.local.historySize('c1')).toBe(0)
    expect(await service.handlers['voice.close']!({ conversation_id: 'c1' })).toEqual({ closed: false })
  })

  it('keeps conversations apart', async () => {
    const { turn, seen } = setup([reply('One.'), reply('Two.')])
    await turn('first', { conversation_id: 'a' })
    await turn('second', { conversation_id: 'b' })
    expect(seen[1]!.input.messages).toEqual([{ role: 'user', text: 'second' }])
  })

  it('is off when a call or screen share is active', async () => {
    const { turn, seen } = setup([reply('no')])
    await expect(turn('hi', { persona_context: { active_call: true } })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    await expect(turn('hi', { persona_context: { screen_sharing: true } })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    expect(seen).toHaveLength(0)
  })

  it('writes no transcript or reply text to any log', async () => {
    const written: string[] = []
    const capture = (chunk: unknown) => {
      written.push(String(chunk))
      return true
    }
    vi.spyOn(process.stdout, 'write').mockImplementation(capture as never)
    vi.spyOn(process.stderr, 'write').mockImplementation(capture as never)
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(' ')))
    const events: IpcEvent[] = []
    const { turn, service } = setup([call('delegate', { task_text: SECRET_WORDS }), reply(`Done with ${SECRET_WORDS}.`)], { emit: (e) => events.push(e) })
    await turn(SECRET_WORDS)
    await service.handlers['voice.close']!({ conversation_id: 'c1' })
    expect(written.join('')).not.toContain(SECRET_WORDS)
    expect(events).toEqual([])
  })
})

describe('T-308 approvals stay on voice.tool_call', () => {
  const tier2 = { node_id: 'send', capability_id: 'comms.message.send', tier: 2, targets: ['amy@example.com'], readback: 'Send a message to amy at example dot com, saying hello.', voice_can_approve: true, taint_sources: [] }
  const tier3 = { ...tier2, node_id: 'del', capability_id: 'files.crud.delete', tier: 3, voice_can_approve: false, readback: 'Delete old dot t x t.' }

  function event(c: typeof tier2): TaskEvent {
    return { type: 'task.needs_confirmation', payload: { task_id: 'task-1', at: 'now', ...c, preview: { targets: c.targets, escalations: [] } } } as TaskEvent
  }

  it('a tier-2 read-back is spoken from its exact text in the neutral register with no model call', async () => {
    const events: IpcEvent[] = []
    const g = fakeGateway([])
    const state = { value: 'needs_confirmation' as State, confirmations: [tier2] }
    const r = fakeRuntime(state)
    const service = createVoiceService({ gateway: g.gateway, runtime: r.runtime, catalog: loadCatalog(), emit: (e) => events.push(e) })
    await service.toolCall({ tool: 'delegate', task_text: 'send amy a hello' })
    service.handleEvent(event(tier2))
    expect(g.seen).toHaveLength(0)
    const payload = (events[0] as { payload: { segments: Array<{ text: string; register: string }>; awaiting_voice_approval: boolean } }).payload
    expect(payload.awaiting_voice_approval).toBe(true)
    const readback = payload.segments.find((s) => s.text === tier2.readback)
    expect(readback?.register).toBe('neutral')
    // The spoken yes goes through voice.tool_call and relays the runtime's own text.
    const ok = await service.toolCall({ tool: 'approve', transcript: 'yes' })
    expect(ok.ok).toBe(true)
    expect(r.spies.confirm).toHaveBeenCalledWith(expect.objectContaining({ method: 'voice', readback: tier2.readback }))
  })

  it('tier 3 is narrated neutrally and a spoken yes is refused', async () => {
    const events: IpcEvent[] = []
    const g = fakeGateway([])
    const r = fakeRuntime({ value: 'needs_confirmation', confirmations: [tier3] })
    r.spies.confirm.mockImplementation(() => {
      throw new RpcFailure('E_DENIED', 'voice cannot approve tier 3')
    })
    const service = createVoiceService({ gateway: g.gateway, runtime: r.runtime, catalog: loadCatalog(), emit: (e) => events.push(e) })
    await service.toolCall({ tool: 'delegate', task_text: 'delete it' })
    service.handleEvent(event(tier3))
    const payload = (events[0] as { payload: { segments: Array<{ register: string }>; awaiting_voice_approval: boolean } }).payload
    expect(payload.awaiting_voice_approval).toBe(false)
    expect(payload.segments.every((s) => s.register === 'neutral')).toBe(true)
    const refused = await service.toolCall({ tool: 'approve', transcript: 'yes' })
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/confirm sheet/)
  })
})

describe('T-308 voice.local_config', () => {
  const config = (context: Record<string, unknown> = {}, settings: Record<string, unknown> = {}, glossary: string[] = []) => {
    const { service } = setup([], { glossary })
    return service.handlers['voice.local_config']!(IPC_METHODS['voice.local_config'].params.parse({ persona_context: context, settings }))
  }

  it('returns the glossary, engine, native voice, persona delivery and mode', async () => {
    const result = await config({ persona_id: 'velvet', speed: 1 }, { stt_engine: 'parakeet', native_voice: 'com.apple.voice.x', strategy: 'instruct' }, ['  Amy\n', 'Amy', 'Omnis'])
    expect(result).toMatchObject({
      mode: 'voice',
      glossary: ['Amy', 'Omnis'],
      stt_engine: 'parakeet',
      native_voice: 'com.apple.voice.x',
      persona: { id: 'velvet', strategy: 'instruct', speed: 0.9, kokoro_voice: 'af_nicole' },
    })
    expect(result.persona.instruct).toMatch(/low, warm/)
    expect(result.design_prompt).toMatch(/synthetic adult female voice/)
    expect(result.design_prompt_hash).toMatch(/^[0-9a-f]{16}$/)
  })

  it('defaults to apple, the system voice and the designed strategy; instruct only goes out for that strategy', async () => {
    const result = await config({ persona_id: 'bold' })
    expect(result).toMatchObject({ stt_engine: 'apple', native_voice: '', persona: { id: 'bold', strategy: 'designed' } })
    expect(result.persona.instruct).toBeUndefined()
  })

  it('applies the context rules: work forces professional, nearby whispers, a call is off', async () => {
    expect((await config({ persona_id: 'velvet', profile: 'work' })).persona.id).toBe('professional')
    const whisper = await config({ persona_id: 'bold', people_nearby: true })
    expect(whisper).toMatchObject({ mode: 'whisper', persona: { id: 'whisper' } })
    await expect(config({ active_call: true })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
  })

  it('does not accept an unknown setting', () => {
    expect(IPC_METHODS['voice.local_config'].params.safeParse({ settings: { persona: 'velvet' } }).success).toBe(false)
    expect(IPC_METHODS['voice.turn'].params.safeParse({ conversation_id: 'c', transcript: 'x', persona: 'velvet' }).success).toBe(false)
  })
})

describe('T-309 voice.turn records no content', () => {
  it('neither transcript, tool arguments nor reply reach logs, spans or cache files', async () => {
    const TRANSCRIPT = 'quokka-transcript-marker'
    const ARGS = 'narwhal-argument-marker'
    const REPLY = 'platypus-reply-marker'
    const script = [
      { action: 'tool_call', name: 'delegate', arguments: { task_text: ARGS } },
      { action: 'reply', text: `${REPLY}.` },
    ]
    const spans: unknown[] = []
    const lines: string[] = []
    const gateway = createModelGateway({
      config: loadGatewayConfig({ aliases: { fast: 'f', reason: 'r', computer: 'c', voice: 'v', embed: 'e', transcribe: 't' }, budget: { maxTotalTokens: 1000 } }),
      transport: { complete: async () => ({ output: script.shift(), usage: { inputTokens: 5, outputTokens: 6 } }) },
      tracer: { record: (span) => spans.push(span) },
      log: { write: (line) => lines.push(line) },
    })
    const r = fakeRuntime()
    const service = createVoiceService({ gateway, runtime: r.runtime, catalog: loadCatalog(), glossary: () => [] })
    const out = await service.handlers['voice.turn']!(IPC_METHODS['voice.turn'].params.parse({ conversation_id: 'c1', transcript: TRANSCRIPT, persona_context: {} }))
    expect(JSON.stringify(out)).toContain(REPLY)
    expect(spans).toHaveLength(2)
    expect(lines).toHaveLength(2)
    const all = JSON.stringify([spans, lines])
    for (const marker of [TRANSCRIPT, ARGS, REPLY]) expect(all).not.toContain(marker)
    expect(spans[0]).toMatchObject({ alias: 'fast', model: 'f', usage: { inputTokens: 5, outputTokens: 6 }, status: 'ok', content: false })
    // The gateway has no on-disk cache: its source imports no fs, so there are no cache files to scan.
    expect(readFileSync(path.join(import.meta.dirname, '../gateway/gateway.ts'), 'utf8')).not.toMatch(/node:fs/)
  })
})
