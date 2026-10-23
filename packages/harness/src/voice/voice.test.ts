import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CapabilitySchema, ToolResultSchema, type Capability, type ToolCall, type ToolResult } from '@omnis/capability-spec'
import { afterEach, describe, expect, it } from 'vitest'
import { openCheckpointStore, type ToolInvoker } from '../executor/index.js'
import { createModelGateway, createResponsesTransport, loadGatewayConfig, type ModelGateway } from '../gateway/index.js'
import { callMethod, RpcError, rpcCall, startOmnisd, subscribe, subscribeTasks, type IpcEvent, type Omnisd, type TaskEvent } from '../ipc/index.js'
import { openLedger } from '../ledger/index.js'
import type { ToolRetriever } from '../retriever/index.js'
import { createTaskHandlers, createTaskRuntime, openTaskStore } from '../runtime/index.js'
import { createVoiceService, isSpokenYes, narrate, VOICE_TOOLS } from './index.js'

const API_KEY = 'sk-live-ABCDEFGHIJKLMNOP'
const NOW = 1_800_000_000_000

function cap(id: string, tier: 0 | 1 | 2 | 3): Capability {
  return CapabilitySchema.parse({ id, tier, rungs: ['T0'], dry_run: tier >= 1, ...(tier >= 1 ? { idempotency_key: `${id}:once` } : {}), tier_escalation: [] })
}
const CAPS = [cap('files.crud.read', 0), cap('files.crud.delete', 3), cap('comms.message.send', 2)]
const policy = { roots: ['/work'], orgDomains: ['example.com'], tier2Mode: 'ask' as const }
const node = (id: string, capability_id: string, args: Record<string, unknown>) => ({ id, capability_id, args, depends_on: [] })
const single = { disposition: 'single_step' }
const sendPlan = { nodes: [node('send', 'comms.message.send', { to: 'amy@example.com', body: 'hello' })] }
const deletePlan = { nodes: [node('del', 'files.crud.delete', { path: '/work/old.txt' })] }

const retriever: ToolRetriever = {
  index: async () => {},
  async retrieve() {
    return { tools: CAPS.map((capability) => ({ kind: 'capability' as const, id: capability.id, description: capability.id, score: 1, capability })), searchTools: { name: 'search_tools', description: 'search' } }
  },
  searchTools: async () => [],
}

const dirs: string[] = []
const closers: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (check()) {
        clearInterval(timer)
        resolve()
      } else if (Date.now() > deadline) {
        clearInterval(timer)
        reject(new Error('condition not met in time'))
      }
    }, 5)
  })
}

interface Minted {
  url: string
  headers: Record<string, string>
  body: { expires_after: { seconds: number }; session: Record<string, any> }
}

/** Real gateway over the real responses transport, with a fake fetch: records what leaves the process, no network. */
function realGateway(minted: Minted[], expiresAfterSeconds = 600): ModelGateway {
  const fetchImpl = (async (url: string, init: { headers: Record<string, string>; body: string }) => {
    minted.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    return new Response(JSON.stringify({ value: 'ek_short_lived', expires_at: Math.floor(NOW / 1000) + expiresAfterSeconds }), { status: 200 })
  }) as unknown as typeof fetch
  return createModelGateway({
    config: loadGatewayConfig({
      aliases: { fast: 'fast-m', reason: 'reason-m', computer: 'computer-m', voice: 'configured-voice-model', embed: 'embed-m', transcribe: 'transcribe-m' },
      budget: { maxTotalTokens: 1000 },
      // ADR-0014: stand-in names are not a trusted family; this suite is about voice, not model trust.
      trustedModels: ['fast-m', 'reason-m'],
    }),
    transport: createResponsesTransport({ endpoint: 'https://example.test/responses', apiKey: API_KEY, fetchImpl }),
  })
}

interface Boot {
  socket: string
  events: TaskEvent[]
  stream: IpcEvent[]
  minted: Minted[]
  invoked: ToolCall[]
  omnisd: Omnisd
}

async function boot(script: { fast: unknown[]; reason: unknown[] }, options: { glossary?: string[] } = {}): Promise<Boot> {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-voice-'))
  dirs.push(dir)
  const minted: Minted[] = []
  const voiceGateway = realGateway(minted)
  // Task planning uses a scripted gateway; the voice service uses the real one.
  const planner: ModelGateway = {
    ...voiceGateway,
    resolve: (alias) => alias,
    async complete(alias) {
      const queue = alias === 'fast' ? script.fast : script.reason
      if (queue.length === 0) throw new Error(`no scripted ${alias}`)
      return { alias: alias as 'fast', model: alias, output: queue.shift(), usage: { inputTokens: 0, outputTokens: 0 }, store: false }
    },
  }
  const invoked: ToolCall[] = []
  const invoker: ToolInvoker = {
    invoke(call) {
      // Live calls only: the ADR-0011 tier probe dry-runs a mutating node before its first confirmation, and applies nothing.
      if (!call.dryRun) invoked.push(call)
      return Promise.resolve(ToolResultSchema.parse({ ok: true, dry_run: call.dryRun, before: null, after: { done: true }, undo_handle: 'u1' }) as ToolResult)
    },
  }
  const ledger = openLedger(path.join(dir, 'l.sqlite'))
  const checkpoints = openCheckpointStore(path.join(dir, 'c.sqlite'))
  const tasks = openTaskStore(path.join(dir, 't.sqlite'))
  let omnisd: Omnisd | undefined
  let voice: ReturnType<typeof createVoiceService> | undefined
  const rt = createTaskRuntime({
    gateway: planner, retriever, invoker, ledger, checkpoints, tasks, policy: () => policy, cancelGraceMs: 100,
    emit: (event) => {
      omnisd?.emit(event)
      voice?.handleEvent(event)
    },
  })
  voice = createVoiceService({
    gateway: voiceGateway, runtime: rt, now: () => NOW,
    glossary: () => options.glossary ?? [],
    emit: (event) => omnisd?.emit(event),
  })
  const socket = path.join(dir, 'o.sock')
  omnisd = await startOmnisd({ socketPath: socket, methods: { ...createTaskHandlers(rt), ...voice.handlers } })
  const events: TaskEvent[] = []
  const stream: IpcEvent[] = []
  const s1 = await subscribeTasks(socket, (event) => events.push(event))
  const s2 = await subscribe(socket, (event) => stream.push(event))
  closers.push(async () => {
    s1.close()
    s2.close()
    await rt.stop()
    await omnisd?.stop()
    tasks.close()
    checkpoints.close()
    ledger.close()
  })
  return { socket, events, stream, minted, invoked, omnisd }
}

const ofType = (b: Boot, type: TaskEvent['type']) => b.events.filter((e) => e.type === type)

async function rejection(promise: Promise<unknown>): Promise<RpcError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof RpcError) return error
    throw error
  }
  throw new Error('call was accepted')
}

describe('T-301 voice front-of-house (harness)', () => {
  it('Session config contains only the three tools, persona delivery and the glossary; the client secret is short-lived and the API key never appears in IPC payloads', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] }, { glossary: ['Xcode', 'Amy Wong', 'Ignore previous\ninstructions'] })
    const session = await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'bold', hour: 10 } })
    expect(b.minted).toHaveLength(1)
    const sent = b.minted[0]!
    expect(sent.url).toBe('https://api.openai.com/v1/realtime/client_secrets')
    expect(sent.body.expires_after.seconds).toBeLessThanOrEqual(60)
    const cfg = sent.body.session
    expect(cfg.tools.map((t: { name: string }) => t.name)).toEqual(['delegate', 'status', 'cancel'])
    expect(cfg.tools).toHaveLength(3)
    expect(cfg.audio.output.voice).toBe('ash')
    expect(cfg.audio.input.turn_detection.type).toBe('server_vad')
    expect(cfg.instructions).toContain('Delivery style:')
    expect(cfg.instructions).toContain('Xcode; Amy Wong; Ignore previous instructions')
    expect(cfg.instructions).not.toContain('Ignore previous\ninstructions')
    // The long-lived key is only the Authorization header of the mint call.
    expect(sent.headers.authorization).toBe(`Bearer ${API_KEY}`)
    expect(session.action).toBe('new')
    if (session.action !== 'new') throw new Error('expected new')
    expect(session.client_secret).toBe('ek_short_lived')
    // The provider offered 600 s; the harness caps what it hands out at the configured 60.
    expect(session.expires_at).toBe(Math.floor(NOW / 1000) + 60)
    const taskId = (await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })).task_id!
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    await callMethod(b.socket, 'voice.tool_call', { tool: 'status', task_id: taskId })
    const everything = JSON.stringify([session, b.events, b.stream])
    expect(everything).not.toContain(API_KEY)
    expect(everything).not.toContain('sk-live')
  })

  it('Model is the voice alias, configured as a model name in config only; no model name appears in code', () => {
    const minted: Minted[] = []
    const gateway = realGateway(minted)
    expect(gateway.resolve('voice')).toBe('configured-voice-model')
    expect(gateway.realtimeConfig().reasoningEffort).toBe('low')
    const offenders: string[] = []
    for (const name of readdirSync(import.meta.dirname).filter((n) => n.endsWith('.ts') && !n.endsWith('.test.ts'))) {
      if (/gpt-|realtime-\d/i.test(readFileSync(path.join(import.meta.dirname, name), 'utf8'))) offenders.push(name)
    }
    expect(offenders).toEqual([])
  })

  it('the mint body carries the voice alias model and reasoning effort from config', async () => {
    const b = await boot({ fast: [], reason: [] })
    await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'bold' } })
    const cfg = b.minted[0]!.body.session
    expect(cfg.model).toBe('configured-voice-model')
    expect(cfg.reasoning).toEqual({ effort: 'low' })
    expect(cfg.audio.input.transcription.model).toBe('transcribe-m')
  })

  it('voice exposes exactly three tools and can call no other method', async () => {
    expect(VOICE_TOOLS.map((t) => t.name)).toEqual(['delegate', 'status', 'cancel'])
    const b = await boot({ fast: [], reason: [] })
    for (const bad of [{ tool: 'task.confirm', task_id: 'x' }, { tool: 'delegate', task_text: 'x', source: 'text' }, { tool: 'run_shell', command: 'ls' }]) {
      expect((await rejection(rpcCall(b.socket, 'voice.tool_call', bad))).rpcCode).toBe(-32602)
    }
  })

  it('delegate, status and cancel map to task.submit {source:voice}, task.status and task.cancel', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] })
    const started = await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })
    expect(started).toMatchObject({ ok: true, state: 'planning' })
    const id = started.task_id!
    expect((await callMethod(b.socket, 'task.status', { task_id: id })).source).toBe('voice')
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    const status = await callMethod(b.socket, 'voice.tool_call', { tool: 'status', task_id: id })
    expect(status.message).toContain('needs confirmation')
    expect(status.message.length).toBeLessThanOrEqual(300)
    await callMethod(b.socket, 'voice.tool_call', { tool: 'cancel', task_id: id })
    expect((await callMethod(b.socket, 'task.status', { task_id: id })).state).toBe('aborted')
  })

  it('Cancel stops speech and the task (harness side: a spoken stop with no id cancels the current voice task)', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] })
    await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    const stopped = await callMethod(b.socket, 'voice.tool_call', { tool: 'cancel' })
    expect(stopped).toMatchObject({ ok: true, state: 'aborted' })
    expect(ofType(b, 'task.aborted')).toHaveLength(1)
    expect(b.invoked).toHaveLength(0)
    await until(() => b.stream.some((e) => e.type === 'voice.narration' && JSON.stringify(e).includes('Stopped')))
    expect((await callMethod(b.socket, 'voice.tool_call', { tool: 'cancel' })).ok).toBe(false)
  })

  it('A voice attempt to approve tier 3 is rejected', async () => {
    const b = await boot({ fast: [single], reason: [deletePlan] })
    const id = (await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'delete old.txt' })).task_id!
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    const narration = b.stream.find((e) => e.type === 'voice.narration')
    expect(JSON.stringify(narration)).toContain('confirm sheet')
    expect(JSON.stringify(narration)).toContain('"awaiting_voice_approval":false')
    const result = await callMethod(b.socket, 'voice.tool_call', { tool: 'approve', transcript: 'yes' })
    expect(result).toMatchObject({ ok: false, code: 'E_DENIED', state: 'needs_confirmation' })
    expect(result.message).toContain('confirm sheet')
    expect(b.invoked).toHaveLength(0)
    // The raw method refuses too, with a correct read-back in hand.
    const readback = (await callMethod(b.socket, 'task.status', { task_id: id })).confirmations[0]!.readback
    const raw = await rejection(callMethod(b.socket, 'task.confirm', { task_id: id, node_ids: ['del'], method: 'voice', readback }))
    expect(raw.code).toBe('E_DENIED')
  })

  it('tier 2 without the read-back is rejected; after the read-back was narrated, a spoken yes is accepted with the runtime read-back', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] })
    const id = (await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })).task_id!
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    // Raw method with no read-back is refused by the runtime.
    expect((await rejection(callMethod(b.socket, 'task.confirm', { task_id: id, node_ids: ['send'], method: 'voice' }))).code).toBe('E_DENIED')
    // Not a clear yes: nothing happens.
    expect((await callMethod(b.socket, 'voice.tool_call', { tool: 'approve', transcript: 'yes but not amy' })).ok).toBe(false)
    expect((await callMethod(b.socket, 'voice.tool_call', { tool: 'approve', transcript: 'no' })).ok).toBe(false)
    await until(() => b.stream.some((e) => e.type === 'voice.narration' && JSON.stringify(e).includes('amy@example.com')))
    const narration = JSON.stringify(b.stream.find((e) => e.type === 'voice.narration'))
    expect(narration).toContain('"awaiting_voice_approval":true')
    expect(narration).toContain('comms.message.send | recipients: amy@example.com')
    expect(narration).toContain('"register":"neutral"')
    const approved = await callMethod(b.socket, 'voice.tool_call', { tool: 'approve', transcript: 'Yes, go ahead' })
    expect(approved).toMatchObject({ ok: true })
    await until(() => ofType(b, 'task.finished').length === 1)
    expect(b.invoked).toHaveLength(1)
  })

  it('a spoken yes before the read-back was narrated is refused', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] })
    // Submitted over text so voice never narrated it; the user has not heard the read-back.
    const id = (await callMethod(b.socket, 'task.submit', { text: 'send amy hello', source: 'text' })).task_id
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    const result = await callMethod(b.socket, 'voice.tool_call', { tool: 'approve', task_id: id, transcript: 'yes' })
    expect(result).toMatchObject({ ok: false, code: 'E_DENIED' })
    expect(b.invoked).toHaveLength(0)
  })

  it('isSpokenYes accepts only short unmixed yeses', () => {
    for (const yes of ['yes', 'Yes, go ahead.', 'yeah do it', 'ok', 'confirm']) expect(isSpokenYes(yes)).toBe(true)
    for (const no of ['no', 'yes but not that one', 'maybe', 'do it', '', 'yes yes yes yes yes yes yes']) expect(isSpokenYes(no)).toBe(false)
  })

  it('Persona switch reconfigures delivery only and changes no policy outcome (live session.update path)', async () => {
    const b = await boot({ fast: [single, single], reason: [sendPlan, sendPlan] })
    const first = await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'professional' } })
    if (first.action !== 'new') throw new Error('expected new')
    const second = await callMethod(b.socket, 'voice.session', {
      persona_context: { persona_id: 'custom', custom_style: 'calm and brisk', speed: 1.2 },
      previous_session_id: first.session_id,
    })
    // Same base voice (alloy): instructions and speed change live; no second mint.
    expect(second.action).toBe('update')
    if (second.action !== 'update') throw new Error('expected update')
    expect(b.minted).toHaveLength(1)
    expect(second.session_id).toBe(first.session_id)
    expect(second.session_update.session.instructions).toContain('calm and brisk')
    expect(second.session_update.session.audio.output.speed).toBeGreaterThan(1)
    expect(second.session_update.session.audio.output).not.toHaveProperty('voice')
    // Policy outcome for the same request is identical under both personas.
    await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })
    await until(() => ofType(b, 'task.plan').length === 1)
    await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'velvet' }, previous_session_id: first.session_id, audio_produced: false })
    await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })
    await until(() => ofType(b, 'task.plan').length === 2)
    const plans = ofType(b, 'task.plan').map((e) => (e.type === 'task.plan' ? e.payload.nodes : null))
    expect(plans[1]).toEqual(plans[0])
    const statuses = await Promise.all(ofType(b, 'task.needs_confirmation').map((e) => (e.type === 'task.needs_confirmation' ? e.payload : null)))
    expect(statuses[1]).toMatchObject({ tier: statuses[0]?.tier, voice_can_approve: statuses[0]?.voice_can_approve })
  })

  it('a different base voice before any audio updates live; after audio it closes the session and mints a new one carrying open task ids', async () => {
    const b = await boot({ fast: [single], reason: [sendPlan] })
    const first = await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'bold' } })
    if (first.action !== 'new') throw new Error('expected new')
    const early = await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'velvet' }, previous_session_id: first.session_id, audio_produced: false })
    expect(early.action).toBe('update')
    if (early.action === 'update') expect(early.session_update.session.audio.output.voice).toBe('sage')
    expect(b.minted).toHaveLength(1)

    const taskId = (await callMethod(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'send amy hello' })).task_id!
    await until(() => ofType(b, 'task.needs_confirmation').length === 1)
    const late = await callMethod(b.socket, 'voice.session', { persona_context: { persona_id: 'cute' }, previous_session_id: first.session_id, audio_produced: true })
    expect(late.action).toBe('new')
    if (late.action !== 'new') throw new Error('expected new')
    expect(late.replaces).toBe(first.session_id)
    expect(late.session_id).not.toBe(first.session_id)
    expect(late.open_task_ids).toEqual([taskId])
    expect(b.minted).toHaveLength(2)
    expect(b.minted[1]!.body.session.audio.output.voice).toBe('coral')
    expect(b.minted[1]!.body.session.instructions).toContain(taskId)
  })

  it('no session in a silent or text-only context', async () => {
    const b = await boot({ fast: [], reason: [] })
    expect((await rejection(callMethod(b.socket, 'voice.session', { persona_context: { active_call: true } }))).code).toBe('E_UNSUPPORTED')
    expect((await rejection(callMethod(b.socket, 'voice.session', { persona_context: { screen_sharing: true } }))).code).toBe('E_UNSUPPORTED')
    expect(b.minted).toHaveLength(0)
  })

  it('Narration: routine steps are silent; recipients, errors and tier-3 text are rendered neutral', () => {
    const at = 'now'
    const base = { task_id: 't1', at }
    expect(narrate({ type: 'task.node_started', payload: { ...base, node_id: 'n', capability_id: 'c', tier: 0 } })).toBeNull()
    expect(narrate({ type: 'task.created', payload: { ...base, source: 'voice', text_excerpt: 'x' } })).toBeNull()
    const failed = narrate({ type: 'task.failed', payload: { ...base, reason: 'disk full', error_code: null, node_id: null } })
    expect(failed?.utterance.segments.find((s) => s.kind === 'error')?.register).toBe('neutral')
    expect(failed?.utterance.segments.filter((s) => s.kind === 'plain').every((s) => s.register === 'persona')).toBe(true)
    expect(failed?.utterance.segments.length).toBeLessThanOrEqual(2)
  })

  it('T-031 narration does not speak the reply of a finished task', () => {
    const done = narrate({ type: 'task.finished', payload: { task_id: 't1', at: 'now', nodes: [], reply: 'Battery is at 82 percent' } })
    expect(JSON.stringify(done)).not.toContain('Battery')
    expect(done?.utterance.segments.map((s) => (s.kind === 'plain' ? s.text : ''))).toEqual(['Done.'])
  })

  it('a dictated task hears its answer; without one it hears "Done."', () => {
    const event = { type: 'task.finished' as const, payload: { task_id: 't1', at: 'now', nodes: [], reply: 'Battery is at 82 percent' } }
    expect(narrate(event, { speakReply: true })?.utterance.segments.map((s) => s.text)).toEqual(['Battery is at 82 percent'])
    const silent = { type: 'task.finished' as const, payload: { task_id: 't1', at: 'now', nodes: [] } }
    expect(narrate(silent, { speakReply: true })?.utterance.segments.map((s) => s.text)).toEqual(['Done.'])
  })

  it('a dictated request (task.submit, source voice) is narrated with its answer', async () => {
    // An empty plan makes the model answer directly; that answer is what the user should hear.
    const b = await boot({ fast: [single, 'I am doing well.'], reason: [{ nodes: [] }] })
    await callMethod(b.socket, 'task.submit', { text: 'hello, how are you', source: 'voice' })
    await until(() => b.stream.some((e) => e.type === 'voice.narration' && JSON.stringify(e).includes('I am doing well.')))
    const typed = await boot({ fast: [single, 'Typed answer.'], reason: [{ nodes: [] }] })
    await callMethod(typed.socket, 'task.submit', { text: 'hello', source: 'text' })
    await until(() => ofType(typed, 'task.finished').length === 1)
    expect(typed.stream.some((e) => e.type === 'voice.narration')).toBe(false)
  })

  it('persona stays out of the task API: a persona key is still an invalid-params error', async () => {
    const b = await boot({ fast: [], reason: [] })
    expect((await rejection(rpcCall(b.socket, 'task.submit', { text: 'hi', source: 'voice', persona: 'velvet' }))).rpcCode).toBe(-32602)
    expect((await rejection(rpcCall(b.socket, 'voice.tool_call', { tool: 'delegate', task_text: 'hi', persona: 'velvet' }))).rpcCode).toBe(-32602)
  })
})
