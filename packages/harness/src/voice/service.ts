/**
 * Voice front-of-house service: mints Realtime sessions and maps the model's
 * three tools onto the task API. It can call task.submit {source:'voice'},
 * task.status, task.cancel and, for a tier-2 spoken yes, task.confirm
 * {method:'voice'} with the read-back the runtime itself produced. It has no
 * handle on any other method, and a tier-3 attempt is refused by the runtime.
 */
import { randomUUID } from 'node:crypto'
import type { z } from 'zod'
import { joinReadbacks, type TaskRuntime } from '../runtime/index.js'
import { loadCatalog, type PersonaCatalog } from '@omnis/persona-catalog'
import type { ModelGateway } from '../gateway/index.js'
import {
  RpcFailure,
  TERMINAL_TASK_STATES,
  type IpcHandlers,
  type IpcEvent,
  type TaskEvent,
  type TaskState,
  type VoiceSessionResult,
  type VoiceSessionParamsSchema,
  type VoiceToolCallParams,
  type VoiceToolCallResult,
} from '../ipc/index.js'
import { createLocalVoice } from './local.js'
import { narrate } from './narration.js'
import { buildInstructions, buildSessionConfig, cleanGlossary, resolveDelivery } from './session.js'

type VoiceRuntime = Pick<TaskRuntime, 'submit' | 'status' | 'cancel' | 'confirm' | 'list'>

export interface VoiceServiceOptions {
  gateway: ModelGateway
  runtime: VoiceRuntime
  /** App, contact, folder and project names from config or memory. Capped and cleaned here. */
  glossary?: () => readonly string[]
  /** Voice ids the API reports at startup. */
  availableVoices?: () => readonly string[]
  catalog?: PersonaCatalog
  /** Receives `voice.narration` events. */
  emit?: (event: IpcEvent) => void
  now?: () => number
}

const AFFIRM = new Set(['yes', 'yeah', 'yep', 'yup', 'confirm', 'confirmed', 'approve', 'approved', 'ok', 'okay', 'sure', 'correct', 'right'])
const FILLER = new Set(['go', 'ahead', 'do', 'it', 'please', 'thanks', 'thank', 'you', 'thats', 'that', 'is', 'omnis', 'proceed'])

/** True only for a short, unmixed yes. "yes but not the second one" is not one. */
export function isSpokenYes(transcript: string): boolean {
  const words = transcript.toLowerCase().replace(/['’]/g, '').split(/[^a-z]+/).filter(Boolean)
  if (words.length === 0 || words.length > 6) return false
  return words.some((w) => AFFIRM.has(w)) && words.every((w) => AFFIRM.has(w) || FILLER.has(w))
}

const isTerminal = (state: TaskState): boolean => TERMINAL_TASK_STATES.includes(state)

function result(partial: Partial<VoiceToolCallResult> & { ok: boolean; message: string }): VoiceToolCallResult {
  return { code: null, task_id: null, state: null, ...partial }
}

export function createVoiceService(options: VoiceServiceOptions) {
  const { gateway, runtime } = options
  const catalog = options.catalog ?? loadCatalog()
  const now = options.now ?? (() => Date.now())
  const sessions = new Map<string, { voice: string }>()
  /** Tasks this voice front-of-house delegated, oldest first. */
  const voiceTasks: string[] = []
  /** Voice tasks that came from dictation (task.submit with source voice), whose answers are read out. */
  const dictated = new Set<string>()
  /** `task:node` keys whose tier-2 read-back was narrated, so the user has heard it. */
  const announced = new Set<string>()

  function openTaskIds(): string[] {
    return runtime
      .list({ limit: 200 })
      .tasks.filter((t) => t.source === 'voice' && !isTerminal(t.state))
      .map((t) => t.task_id)
  }

  function currentTask(wanted?: (state: TaskState) => boolean): string | undefined {
    for (const id of [...voiceTasks].reverse()) {
      const state = runtime.status({ task_id: id }).state
      if (wanted ? wanted(state) : !isTerminal(state)) return id
    }
    return undefined
  }

  async function session(params: z.infer<typeof VoiceSessionParamsSchema>): Promise<VoiceSessionResult> {
    const { delivery, mode, volume } = resolveDelivery(catalog, params.persona_context, options.availableVoices?.())
    if (mode === 'silent' || mode === 'text_only') {
      throw new RpcFailure('E_UNSUPPORTED', 'voice is off in this context; use the text bar')
    }
    const glossary = cleanGlossary(options.glossary?.() ?? [])
    const open = openTaskIds()
    const previous = params.previous_session_id ? sessions.get(params.previous_session_id) : undefined
    const base = { mode, voice: delivery.voice, volume }

    if (previous && params.previous_session_id) {
      // Instructions and speed always change live. A base voice cannot once audio has played.
      const sameVoice = previous.voice === delivery.voice
      if (sameVoice || !params.audio_produced) {
        sessions.set(params.previous_session_id, { voice: delivery.voice })
        return {
          action: 'update',
          session_id: params.previous_session_id,
          ...base,
          session_update: {
            type: 'session.update',
            session: {
              type: 'realtime',
              instructions: buildInstructions(delivery, glossary, open),
              audio: { output: { speed: delivery.speed, ...(sameVoice ? {} : { voice: delivery.voice }) } },
            },
          },
        }
      }
    }

    let secret
    try {
      secret = await gateway.mintRealtimeSecret(buildSessionConfig({ gateway, delivery, glossary, openTaskIds: open }))
    } catch {
      throw new RpcFailure('E_UNSUPPORTED', 'could not start a voice session; use the text bar')
    }
    const ceiling = Math.floor(now() / 1000) + secret.ttlSeconds
    const id = randomUUID()
    sessions.set(id, { voice: delivery.voice })
    if (params.previous_session_id) sessions.delete(params.previous_session_id)
    return {
      action: 'new',
      session_id: id,
      ...base,
      client_secret: secret.value,
      expires_at: Math.min(secret.expiresAt ?? ceiling, ceiling),
      calls_url: secret.callsUrl,
      open_task_ids: open.slice(0, 50),
      replaces: params.previous_session_id ?? null,
    }
  }

  async function approve(params: Extract<VoiceToolCallParams, { tool: 'approve' }>): Promise<VoiceToolCallResult> {
    const taskId = params.task_id ?? currentTask((s) => s === 'needs_confirmation')
    if (!taskId) return result({ ok: false, message: 'Nothing is waiting for approval.' })
    const status = runtime.status({ task_id: taskId })
    if (status.state !== 'needs_confirmation' || status.confirmations.length === 0) {
      return result({ ok: false, message: 'Nothing is waiting for approval.', task_id: taskId, state: status.state })
    }
    if (!isSpokenYes(params.transcript)) {
      return result({ ok: false, message: 'That was not a clear yes, so nothing was approved.', task_id: taskId, state: status.state })
    }
    const items = status.confirmations
    const blocked = items.some((c) => c.tier >= 3 || !c.voice_can_approve || c.taint_sources.length > 0)
    const heard = items.every((c) => announced.has(`${taskId}:${c.node_id}`))
    if (!blocked && !heard) {
      return result({ ok: false, code: 'E_DENIED', message: 'The read-back has not been spoken yet, so nothing was approved.', task_id: taskId, state: status.state })
    }
    try {
      const ack = runtime.confirm({
        task_id: taskId,
        node_ids: items.map((c) => c.node_id),
        method: 'voice',
        // The runtime's own read-back, sent back only after the user heard it. A blocked item is refused there and audited.
        readback: joinReadbacks(items.map((c) => ({ nodeId: c.node_id, readback: c.readback }))),
      })
      return result({ ok: true, message: 'Approved.', task_id: taskId, state: ack.state })
    } catch (error) {
      if (error instanceof RpcFailure) {
        const tier3 = items.some((c) => c.tier >= 3 || !c.voice_can_approve || c.taint_sources.length > 0)
        return result({
          ok: false,
          code: error.code,
          message: tier3 ? 'I cannot approve that by voice. Please use the confirm sheet.' : 'That approval was not accepted.',
          task_id: taskId,
          state: status.state,
        })
      }
      throw error
    }
  }

  async function toolCall(params: VoiceToolCallParams): Promise<VoiceToolCallResult> {
    switch (params.tool) {
      case 'delegate': {
        const { task_id } = runtime.submit({ text: params.task_text, source: 'voice' })
        // task.created may already have listed it as dictated; a delegated task's answer is the model's to speak.
        dictated.delete(task_id)
        if (!voiceTasks.includes(task_id)) voiceTasks.push(task_id)
        return result({ ok: true, message: 'Started.', task_id, state: 'planning' })
      }
      case 'status': {
        try {
          const s = runtime.status({ task_id: params.task_id })
          const detail = s.question ?? s.reason ?? (s.confirmations.length > 0 ? 'waiting for your confirmation' : '')
          const message = `${s.state.replace(/_/g, ' ')}${detail ? `: ${detail}` : ''}`.slice(0, 300)
          return result({ ok: true, message, task_id: s.task_id, state: s.state })
        } catch (error) {
          if (error instanceof RpcFailure) return result({ ok: false, code: error.code, message: 'I do not know that task.' })
          throw error
        }
      }
      case 'cancel': {
        const taskId = params.task_id ?? currentTask()
        if (!taskId) return result({ ok: false, message: 'Nothing is running.' })
        try {
          const ack = await runtime.cancel({ task_id: taskId })
          return result({ ok: true, message: 'Cancelled.', task_id: taskId, state: ack.state })
        } catch (error) {
          if (error instanceof RpcFailure) return result({ ok: false, code: error.code, message: 'I could not cancel that.', task_id: taskId })
          throw error
        }
      }
      case 'approve':
        return approve(params)
    }
  }

  /** Feed every task event here. Only tasks voice delegated or dictated are narrated. */
  function handleEvent(event: TaskEvent): void {
    // Dictation submits through task.submit with source voice, not through delegate; it is narrated the same way.
    if (event.type === 'task.created' && event.payload.source === 'voice' && !voiceTasks.includes(event.payload.task_id)) {
      voiceTasks.push(event.payload.task_id)
      dictated.add(event.payload.task_id)
    }
    if (!voiceTasks.includes(event.payload.task_id)) return
    const line = narrate(event, { speakReply: dictated.has(event.payload.task_id) })
    if (!line) return
    if (line.awaiting_voice_approval) for (const node of line.node_ids) announced.add(`${line.task_id}:${node}`)
    options.emit?.({
      type: 'voice.narration',
      payload: {
        task_id: line.task_id,
        segments: line.utterance.segments,
        awaiting_voice_approval: line.awaiting_voice_approval,
      },
    })
  }

  const local = createLocalVoice({
    gateway,
    catalog,
    glossary: () => options.glossary?.() ?? [],
    openTaskIds,
    // Only delegate, status and cancel reach this; the local loop refuses every other name first.
    toolCall,
  })

  const handlers: IpcHandlers = {
    'voice.session': (params) => session(params),
    'voice.tool_call': (params) => toolCall(params),
    'voice.local_config': async (params) => local.localConfig(params),
    'voice.turn': (params) => local.turn(params),
    'voice.close': (params) => local.close(params.conversation_id),
  }
  return { handlers, handleEvent, toolCall, session, local }
}

export type VoiceService = ReturnType<typeof createVoiceService>
