/**
 * Local voice front-of-house (ADR-0009). The helper hears and speaks; this file decides what to
 * say. `voice.turn` is a short tool-calling conversation on the `fast` alias with exactly the three
 * front-of-house tools. The model has no approve tool: a call to anything else is refused here and
 * never reaches the runtime. History lives in memory only and nothing here logs a transcript or a
 * reply. The persona is input to wording and delivery only.
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { localDelivery, renderUtterance, type PersonaCatalog, type RenderedSegment } from '@omnis/persona-catalog'
import type { ModelGateway } from '../gateway/index.js'
import {
  RpcFailure,
  VoiceToolCallParamsSchema,
  type VoiceLocalConfigResult,
  type VoicePersonaContext,
  type VoiceToolCallParams,
  type VoiceToolCallResult,
  type VoiceLocalSettings,
} from '../ipc/index.js'
import { buildTurnInstructions, cleanGlossary, resolveContext } from './session.js'
import { VOICE_TOOLS } from './tools.js'

export const MAX_HISTORY_TURNS = 12
export const MAX_CONVERSATIONS = 16
/** Model steps per turn: up to three tool calls, then the reply. */
export const MAX_STEPS = 4
const MAX_REPLY_CHARS = 1500
const MAX_SEGMENTS = 20

const MODEL_TOOLS = new Set<string>(VOICE_TOOLS.map((tool) => tool.name))

const TURN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['tool_call', 'reply'] },
    name: { type: 'string', enum: [...MODEL_TOOLS] },
    arguments: { type: 'object' },
    text: { type: 'string' },
  },
} as const

const ModelStepSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('tool_call'), name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).default({}) }),
  z.object({ action: z.literal('reply'), text: z.string() }),
])

type Message =
  | { role: 'user' | 'assistant'; text: string }
  | { role: 'tool_call'; name: string; arguments: unknown }
  | { role: 'tool_result'; name: string; result: unknown }

interface Exchange {
  user: string
  assistant: string
}

export interface LocalVoiceDeps {
  gateway: ModelGateway
  catalog: PersonaCatalog
  glossary: () => readonly string[]
  openTaskIds: () => string[]
  /** The same mapping `voice.tool_call` uses; only ever called with delegate, status or cancel. */
  toolCall: (params: VoiceToolCallParams) => Promise<VoiceToolCallResult>
}

export function designPromptHash(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex').slice(0, 16)
}

/** Sentences, so playback can start on the first one. Each stays under the helper's per-segment cap. */
export function splitReply(text: string): string[] {
  const clean = text.replace(/\s+/g, ' ').trim().slice(0, MAX_REPLY_CHARS)
  const sentences = clean.match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) ?? []
  return sentences.map((s) => s.trim()).filter((s) => s.length > 0).slice(0, MAX_SEGMENTS)
}

function parseStep(output: unknown): z.infer<typeof ModelStepSchema> | null {
  let value = output
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return null
    }
  }
  const parsed = ModelStepSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function createLocalVoice(deps: LocalVoiceDeps) {
  const { gateway, catalog } = deps
  const conversations = new Map<string, Exchange[]>()

  function resolveSpeaking(context: VoicePersonaContext) {
    const resolved = resolveContext(catalog, context)
    if (resolved.mode === 'silent' || resolved.mode === 'text_only') {
      throw new RpcFailure('E_UNSUPPORTED', 'voice is off in this context; use the text bar')
    }
    return { persona: resolved.persona, mode: resolved.mode }
  }

  function localConfig(params: { persona_context: VoicePersonaContext; settings: VoiceLocalSettings }): VoiceLocalConfigResult {
    const { persona, mode } = resolveSpeaking(params.persona_context)
    const delivery = localDelivery(persona, { speed: params.persona_context.speed }, params.settings.strategy ? { strategy: params.settings.strategy } : {})
    return {
      mode,
      glossary: cleanGlossary(deps.glossary()),
      stt_engine: params.settings.stt_engine ?? 'apple',
      native_voice: params.settings.native_voice ?? '',
      persona: {
        id: persona.id,
        strategy: delivery.strategy,
        kokoro_voice: delivery.kokoro_voice,
        ...(delivery.strategy === 'instruct' ? { instruct: delivery.instruct } : {}),
        speed: delivery.speed,
      },
      design_prompt: delivery.design_prompt,
      design_prompt_hash: designPromptHash(delivery.design_prompt),
    }
  }

  function remember(id: string, exchange: Exchange): void {
    const list = conversations.get(id) ?? []
    list.push(exchange)
    conversations.delete(id)
    conversations.set(id, list.slice(-MAX_HISTORY_TURNS))
    // Oldest conversation goes first, so an abandoned one cannot pile up.
    while (conversations.size > MAX_CONVERSATIONS) {
      const oldest = conversations.keys().next().value
      if (oldest === undefined) break
      conversations.delete(oldest)
    }
  }

  async function runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!MODEL_TOOLS.has(name)) return { ok: false, message: 'That tool does not exist.' }
    const parsed = VoiceToolCallParamsSchema.safeParse({ ...args, tool: name })
    if (!parsed.success) return { ok: false, message: 'Bad tool arguments.' }
    try {
      const { ok, message } = await deps.toolCall(parsed.data)
      return { ok, message }
    } catch {
      return { ok: false, message: 'That did not work.' }
    }
  }

  async function turn(params: { conversation_id: string; transcript: string; persona_context: VoicePersonaContext }): Promise<{ segments: RenderedSegment[] }> {
    const { persona } = resolveSpeaking(params.persona_context)
    const instructions = buildTurnInstructions(persona, cleanGlossary(deps.glossary()), deps.openTaskIds().slice(0, 50))
    const messages: Message[] = []
    for (const exchange of conversations.get(params.conversation_id) ?? []) {
      messages.push({ role: 'user', text: exchange.user }, { role: 'assistant', text: exchange.assistant })
    }
    messages.push({ role: 'user', text: params.transcript })

    let reply: string | null = null
    let lastMessage = ''
    for (let step = 0; step < MAX_STEPS && reply === null; step += 1) {
      let output: unknown
      try {
        output = (await gateway.complete('fast', { task: 'voice front-of-house turn', instructions, tools: VOICE_TOOLS, messages, json_schema: TURN_JSON_SCHEMA }, { record_content: false })).output
      } catch {
        throw new RpcFailure('E_UNSUPPORTED', 'could not reach the voice model; use the text bar')
      }
      const parsed = parseStep(output)
      if (!parsed) throw new RpcFailure('E_UNSUPPORTED', 'the voice model gave an answer I could not use')
      if (parsed.action === 'reply') {
        reply = parsed.text
        break
      }
      const result = await runTool(parsed.name, parsed.arguments)
      lastMessage = String((result as { message?: unknown }).message ?? '')
      messages.push({ role: 'tool_call', name: parsed.name, arguments: parsed.arguments }, { role: 'tool_result', name: parsed.name, result })
    }
    const text = (reply ?? lastMessage) || 'Sorry, I could not finish that.'
    const sentences = splitReply(text)
    const spoken = sentences.length > 0 ? sentences : ['Sorry, I could not finish that.']
    remember(params.conversation_id, { user: params.transcript, assistant: spoken.join(' ') })
    return { segments: renderUtterance(spoken.map((sentence) => ({ kind: 'plain' as const, text: sentence }))).segments }
  }

  return {
    localConfig,
    turn,
    close(conversationId: string): { closed: boolean } {
      return { closed: conversations.delete(conversationId) }
    },
    /** Test and diagnostics: how many exchanges are held, never their content. */
    historySize(conversationId: string): number {
      return conversations.get(conversationId)?.length ?? 0
    },
  }
}

export type LocalVoice = ReturnType<typeof createLocalVoice>
