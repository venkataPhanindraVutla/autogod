/**
 * A specialist plans and reviews only the tools its retriever surfaced.
 * Persona is accepted and ignored: it changes delivery, not the policy pass
 * (AGENTS.md). A tier on the request is not a contract field, so it is rejected
 * instead of applied.
 */
import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { createLogger, type Logger } from '@omnis/shared'
import { z } from 'zod'
import type { ModelGateway } from '../gateway/gateway.js'
import { evaluateGraph, type GraphPass } from '../policy/engine.js'
import { planGraph } from '../planner/plan.js'
import type { TaskGraph } from '../executor/graph.js'
import type { ToolRetriever } from '../retriever/retriever.js'
import type { TaintDecision, TaintTracker } from '../taint/tracker.js'
import { AgentError } from './errors.js'
import { assertOwned, scopeInjected, scopeRetrieval, scopeSearch, type SpecialistView } from './scope.js'
import { SPECIALIST_DOMAINS, SPECIALIST_INSTRUCTIONS, SPECIALIST_LIST, SpecialistIdSchema, specialistOwns, type SpecialistId } from './specialists.js'

const TAINT_EXPLANATIONS = new Set([
  'voice cannot approve a tier 3 action',
  'a tainted value in a tier 2 or higher argument requires confirmation that names the source',
  'confirmation does not name every tainted source',
])

const OptionsSchema = z.strictObject({
  persona: z.string().min(1).optional(),
  context: z.unknown().optional(),
  confirmation: z.unknown().optional(),
  approval: z
    .strictObject({
      nodeId: z.string().min(1),
      method: z.enum(['click', 'key', 'voice']),
    })
    .optional(),
})

interface ParsedOptions {
  persona?: string
  context?: unknown
  confirmation?: unknown
  approval?: { nodeId: string; method: 'click' | 'key' | 'voice' }
  signal?: AbortSignal
  tracker?: TaintTracker
}

export interface SpecialistPlan {
  view: SpecialistView
  graph: TaskGraph
  policy: GraphPass
}

export interface Specialist {
  readonly id: SpecialistId
  readonly domains: readonly string[]
  readonly instructions: string
  load(query: string, signal?: AbortSignal): Promise<SpecialistView>
  search(query: string, options?: { signal?: AbortSignal; limit?: number }): Promise<SpecialistView>
  bind(tools: unknown): SpecialistView
  plan(intent: unknown, options?: unknown): Promise<SpecialistPlan>
  review(nodes: unknown, options?: unknown): GraphPass
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return 'E_UNSUPPORTED'
}

function isSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value
}

function isTracker(value: unknown): value is TaintTracker {
  if (typeof value !== 'object' || value === null) return false
  const record = value as { assess?: unknown; tag?: unknown }
  return typeof record.assess === 'function' && typeof record.tag === 'function'
}

function parseOptions(options: unknown, kind: 'plan' | 'review'): ParsedOptions {
  if (options === undefined) return {}
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new AgentError('E_UNSUPPORTED', `a ${kind} argument is not part of the agent contract`)
  }
  const record = options as Record<string, unknown>
  if (record.signal !== undefined && !isSignal(record.signal)) {
    throw new AgentError('E_UNSUPPORTED', `a ${kind} argument is not part of the agent contract`)
  }
  if (record.tracker !== undefined && !isTracker(record.tracker)) {
    throw new AgentError('E_UNSUPPORTED', `a ${kind} argument is not part of the agent contract`)
  }
  const data: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(record)) {
    if (key === 'signal' || key === 'tracker') continue
    data[key] = value
  }
  const parsed = OptionsSchema.safeParse(data)
  if (!parsed.success) {
    throw new AgentError('E_UNSUPPORTED', `a ${kind} argument is not part of the agent contract`)
  }
  return {
    ...parsed.data,
    signal: record.signal as AbortSignal | undefined,
    tracker: record.tracker as TaintTracker | undefined,
  }
}

function readArgs(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new AgentError('E_UNSUPPORTED', 'a graph node does not match the capability contract')
  }
  return value as Record<string, unknown>
}

function readNodes(
  specialist: SpecialistId,
  nodes: unknown,
): Array<{ id: string; capability: Capability; args: Record<string, unknown> }> {
  if (!Array.isArray(nodes)) {
    throw new AgentError('E_UNSUPPORTED', 'a graph node does not match the capability contract')
  }
  return nodes.map((raw) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new AgentError('E_UNSUPPORTED', 'a graph node does not match the capability contract')
    }
    const record = raw as Record<string, unknown>
    const id = z.string().min(1).safeParse(record.id)
    const capability = CapabilitySchema.safeParse(record.capability)
    if (!id.success || !capability.success) {
      throw new AgentError('E_UNSUPPORTED', 'a graph node does not match the capability contract')
    }
    assertOwned(specialist, capability.data.id)
    return { id: id.data, capability: capability.data, args: readArgs(record.args) }
  })
}

function rejectVoice(pass: GraphPass, approval: ParsedOptions['approval']): void {
  if (approval?.method !== 'voice') return
  if (pass.confirmations.some((item) => item.tier >= 3)) {
    throw new AgentError('E_DENIED', 'voice cannot approve a tier 3 action')
  }
}

function rejectTaint(decision: TaintDecision): void {
  if (decision.allowed) return
  const explanation =
    decision.error && TAINT_EXPLANATIONS.has(decision.error.explanation)
      ? decision.error.explanation
      : 'a tainted value in a tier 2 or higher argument requires confirmation that names the source'
  throw new AgentError('E_DENIED', explanation)
}

function guard(
  specialist: SpecialistId,
  nodes: readonly { id: string; capability: Capability; args: Record<string, unknown> }[],
  options: ParsedOptions,
): GraphPass {
  for (const node of nodes) {
    if (!specialistOwns(specialist, node.capability.id)) assertOwned(specialist, node.capability.id)
  }
  const policy = evaluateGraph(nodes, options.context ?? {})
  if (options.tracker) {
    for (const node of nodes) {
      rejectTaint(
        options.tracker.assess({
          node,
          context: options.context,
          confirmation: options.confirmation,
        }),
      )
    }
  }
  rejectVoice(policy, options.approval)
  return policy
}

export function createSpecialist(options: {
  id: unknown
  retriever?: ToolRetriever
  gateway?: ModelGateway
  log?: Logger
  /** Overrides the built-in hints. Empty removes them. Policy and taint never read this. */
  instructions?: string
}): Specialist {
  const parsedId = SpecialistIdSchema.safeParse(options.id)
  if (!parsedId.success) throw new AgentError('E_UNSUPPORTED', `specialist is not one of ${SPECIALIST_LIST}`)
  const id = parsedId.data
  const retriever = options.retriever
  const gateway = options.gateway
  const log = options.log ?? createLogger()
  const domains: readonly string[] = [...SPECIALIST_DOMAINS[id]]
  const hints = options.instructions ?? SPECIALIST_INSTRUCTIONS[id]

  function hinted(view: SpecialistView): SpecialistView {
    return hints.length > 0 ? { ...view, instructions: hints } : view
  }

  async function retrieveScoped(query: string, signal?: AbortSignal) {
    if (!retriever) throw new AgentError('E_UNSUPPORTED', 'specialist has no tool source')
    const text = z.string().trim().min(1).safeParse(query)
    if (!text.success) throw new AgentError('E_UNSUPPORTED', 'a retrieval query is empty')
    if (signal?.aborted) throw new AgentError('E_TIMEOUT', 'aborted before the specialist route')
    const retrieval = await retriever.retrieve(text.data, { signal })
    return scopeRetrieval(id, retrieval)
  }

  async function load(query: string, signal?: AbortSignal): Promise<SpecialistView> {
    try {
      const scoped = await retrieveScoped(query, signal)
      log.info('agents.load', { specialist: id, capabilityIds: scoped.capabilities.map((item) => item.id) })
      return hinted(scoped.view)
    } catch (error) {
      log.error('agents.failed', { specialist: id, code: codeOf(error) })
      throw error
    }
  }

  return {
    id,
    domains,
    instructions: hints,
    load,

    async search(query, searchOptions) {
      if (!retriever) throw new AgentError('E_UNSUPPORTED', 'specialist has no tool source')
      const text = z.string().trim().min(1).safeParse(query)
      if (!text.success) throw new AgentError('E_UNSUPPORTED', 'a retrieval query is empty')
      if (searchOptions?.signal?.aborted) throw new AgentError('E_TIMEOUT', 'aborted before the specialist route')
      try {
        const hits = await retriever.searchTools(text.data, searchOptions)
        const scoped = scopeSearch(id, hits)
        log.info('agents.search', { specialist: id, capabilityIds: scoped.capabilities.map((item) => item.id) })
        return hinted(scoped.view)
      } catch (error) {
        log.error('agents.failed', { specialist: id, code: codeOf(error) })
        throw error
      }
    },

    bind(tools) {
      const scoped = scopeInjected(id, tools)
      log.info('agents.bind', { specialist: id, capabilityIds: scoped.capabilities.map((item) => item.id) })
      return hinted(scoped.view)
    },

    async plan(intent, planOptions) {
      const parsed = parseOptions(planOptions, 'plan')
      // Delivery only. The planner input is the intent and the scoped capability ids.
      void parsed.persona
      const text = z.string().trim().min(1).safeParse(intent)
      if (!text.success) throw new AgentError('E_UNSUPPORTED', 'intent is empty')
      if (!gateway) throw new AgentError('E_UNSUPPORTED', 'specialist has no model gateway')
      try {
        const scoped = await retrieveScoped(text.data, parsed.signal)
        if (parsed.signal?.aborted) throw new AgentError('E_TIMEOUT', 'aborted before the specialist route')
        const graph = await planGraph(
          { intent: text.data, capabilities: scoped.capabilities, signal: parsed.signal },
          gateway,
        )
        for (const node of graph.nodes) {
          const catalog = scoped.capabilities.find((item) => item.id === node.capability.id)
          if (!catalog || node.capability.tier !== catalog.tier) {
            throw new AgentError('E_UNSUPPORTED', 'the planner does not set a tier')
          }
          assertOwned(id, node.capability.id)
        }
        const policy = guard(
          id,
          graph.nodes.map((node) => ({ id: node.id, capability: node.capability, args: node.args })),
          parsed,
        )
        log.info('agents.plan', { specialist: id, capabilityIds: scoped.capabilities.map((item) => item.id) })
        return { view: hinted(scoped.view), graph, policy }
      } catch (error) {
        log.error('agents.failed', { specialist: id, code: codeOf(error) })
        throw error
      }
    },

    review(nodes, reviewOptions) {
      const parsed = parseOptions(reviewOptions, 'review')
      void parsed.persona
      try {
        const read = readNodes(id, nodes)
        const policy = guard(id, read, parsed)
        log.info('agents.review', { specialist: id, capabilityIds: read.map((node) => node.capability.id) })
        return policy
      } catch (error) {
        log.error('agents.failed', { specialist: id, code: codeOf(error) })
        throw error
      }
    },
  }
}
