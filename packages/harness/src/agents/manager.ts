/**
 * Manager topology from ARCHITECTURE §4.2. Single-step intents bypass the
 * manager. Ambiguous intents stop at the router's question. Unsafe intents
 * stay flagged and are not handed off: T-008 left continuation unspecified,
 * and a handoff would start domain work before the policy pass.
 *
 * Handoff selection uses the fast alias. The reason alias stays with
 * planGraph, and embed stays with the retriever. The manager does not receive
 * a tool catalog.
 */
import { createLogger, type Logger } from '@omnis/shared'
import { z } from 'zod'
import { BudgetExceededError, GatewayError } from '../gateway/errors.js'
import type { ModelGateway } from '../gateway/gateway.js'
import { classifyIntent, type IntentRoute } from '../planner/router.js'
import { RetrieverError } from '../retriever/errors.js'
import { AgentError } from './errors.js'
import type { SpecialistView } from './scope.js'
import type { Specialist } from './specialist.js'
import { SPECIALIST_IDS, SpecialistIdSchema, type SpecialistId } from './specialists.js'
import { AgentTraceSchema, emptyTrace, type AgentTrace } from './trace.js'

const RouteInputSchema = z.strictObject({
  intent: z.string(),
  persona: z.string().min(1).optional(),
})

const HandoffSelectionSchema = z.strictObject({
  handoffs: z
    .array(
      z.strictObject({
        to: SpecialistIdSchema,
      }),
    )
    .min(1)
    .max(SPECIALIST_IDS.length),
})

const HANDOFF_JSON_SCHEMA = z.toJSONSchema(HandoffSelectionSchema)

export interface ManagerResult {
  route: IntentRoute
  trace: AgentTrace
  views: SpecialistView[]
}

export interface FocusResult {
  trace: AgentTrace
  view: SpecialistView
}

export interface Manager {
  route(input: unknown, signal?: AbortSignal): Promise<ManagerResult>
  focus(specialist: unknown, query: unknown, signal?: AbortSignal): Promise<FocusResult>
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AgentError('E_TIMEOUT', 'aborted before the specialist route')
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return 'E_UNSUPPORTED'
}

function withTrace(error: unknown, trace: AgentTrace): Error {
  if (error instanceof AgentError) return new AgentError(error.code, error.message, trace)
  if (error instanceof RetrieverError || error instanceof GatewayError) {
    return new AgentError(error.code, 'specialist tool retrieval failed', trace)
  }
  if (error instanceof BudgetExceededError) return error
  return new AgentError('E_UNSUPPORTED', 'specialist tool retrieval failed', trace)
}

async function selectHandoffs(
  gateway: ModelGateway,
  intent: string,
  signal: AbortSignal | undefined,
): Promise<SpecialistId[]> {
  const completion = await gateway.complete(
    'fast',
    {
      task: 'select specialists',
      intent,
      specialists: [...SPECIALIST_IDS],
      schema: HANDOFF_JSON_SCHEMA,
    },
    { signal },
  )
  if (typeof completion.output === 'string') {
    throw new AgentError('E_UNSUPPORTED', 'handoff selection was not structured output')
  }
  const parsed = HandoffSelectionSchema.safeParse(completion.output)
  if (!parsed.success) {
    throw new AgentError('E_UNSUPPORTED', 'handoff selection did not match the specialist schema')
  }
  const seen = new Set<string>()
  for (const handoff of parsed.data.handoffs) {
    if (seen.has(handoff.to)) {
      throw new AgentError('E_UNSUPPORTED', 'a specialist is handed off more than once')
    }
    seen.add(handoff.to)
  }
  return parsed.data.handoffs.map((handoff) => handoff.to)
}

function traceFor(ids: readonly SpecialistId[]): AgentTrace {
  return AgentTraceSchema.parse({
    handoffs: ids.map((to, index) => ({ from: 'manager', to, index })),
    focused: [],
  })
}

export function createManager(options: {
  gateway: ModelGateway
  specialists: readonly Specialist[]
  log?: Logger
}): Manager {
  const gateway = options.gateway
  const log = options.log ?? createLogger()
  const byId = new Map<SpecialistId, Specialist>()
  for (const specialist of options.specialists) {
    if (byId.has(specialist.id)) throw new AgentError('E_UNSUPPORTED', 'duplicate specialist registration')
    byId.set(specialist.id, specialist)
  }

  async function loadView(
    specialist: Specialist,
    query: string,
    signal: AbortSignal | undefined,
    trace: AgentTrace,
  ): Promise<SpecialistView> {
    try {
      return await specialist.load(query, signal)
    } catch (error) {
      const wrapped = withTrace(error, trace)
      log.error('agents.failed', { code: codeOf(wrapped) })
      throw wrapped
    }
  }

  return {
    async route(input, signal) {
      throwIfAborted(signal)
      const parsed = RouteInputSchema.safeParse(input)
      if (!parsed.success) throw new AgentError('E_UNSUPPORTED', 'a route argument is not part of the agent contract')
      // Persona is delivery only. classifyIntent receives the intent string and nothing else.
      void parsed.data.persona
      const route = await classifyIntent(gateway, parsed.data.intent, signal)
      if (route.disposition !== 'multi_step') {
        log.info('agents.route', { disposition: route.disposition, handoffs: 0 })
        return { route, trace: emptyTrace(), views: [] }
      }
      throwIfAborted(signal)
      const intent = parsed.data.intent.trim()
      const targets = await selectHandoffs(gateway, intent, signal)
      const trace = traceFor(targets)
      for (const handoff of trace.handoffs) {
        log.info('agents.handoff', { to: handoff.to, index: handoff.index })
      }
      const views: SpecialistView[] = []
      for (const handoff of trace.handoffs) {
        const specialist = byId.get(handoff.to)
        if (!specialist) throw new AgentError('E_UNSUPPORTED', 'specialist is not registered', trace)
        views.push(await loadView(specialist, intent, signal, trace))
      }
      return { route, trace, views }
    },

    async focus(specialist, query, signal) {
      throwIfAborted(signal)
      const id = SpecialistIdSchema.safeParse(specialist)
      if (!id.success) throw new AgentError('E_UNSUPPORTED', 'specialist is not one of system, files, dev')
      const text = z.string().trim().min(1).safeParse(query)
      if (!text.success) throw new AgentError('E_UNSUPPORTED', 'a retrieval query is empty')
      const trace = AgentTraceSchema.parse({
        handoffs: [],
        focused: [{ from: 'manager', to: id.data }],
      })
      log.info('agents.focused', { to: id.data })
      const found = byId.get(id.data)
      if (!found) throw new AgentError('E_UNSUPPORTED', 'specialist is not registered', trace)
      const view = await loadView(found, text.data, signal, trace)
      return { trace, view }
    },
  }
}
