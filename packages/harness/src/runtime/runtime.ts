/**
 * Task runtime (T-020). One request, whatever its source, goes through the
 * same pipeline: router → (recipe hook) → single-step plan or manager handoff
 * and specialist plans → whole-graph policy pass → executor with the taint
 * gate → ledger → report. This file owns the task state machine; policy,
 * taint and execution stay in their own modules and are never bypassed.
 *
 * Persona is not a parameter of anything here. Approvals come only through
 * `confirm`, which is the one place the voice rules (no tier 3, exact
 * read-back, echoed taint ids) are enforced.
 */
import { ToolResultSchema, type Capability, type Rung, type Tier, type ToolResult } from '@omnis/capability-spec'
import { createId, createLogger, redact, type Logger } from '@omnis/shared'
import { BudgetExceededError, GatewayError, TransportError, type ModelGateway } from '../gateway/index.js'
import { createManager, createSpecialist, SPECIALIST_IDS, specialistOwns, AgentError, type Manager, type Specialist, type SpecialistId } from '../agents/index.js'
import { ExecutorError, parseGraph, probeGraph, runGraph, type NodeProbe, type ReplanHook, type TierFloor, type Approval, type CheckpointStore, type PendingConfirmation, type RunResult, type StoredNode, type TaskGraph, type ToolCall, type ToolInvoker } from '../executor/index.js'
import { RpcFailure, TaskEventSchema, TERMINAL_TASK_STATES, CAPS, type TaskAck, type TaskConfirmParams, type TaskEvent, type TaskState, type TaskStatusResult, type TaskSubmitParams, type TaskSummary, type PendingConfirmationView } from '../ipc/index.js'
import { ledgerNode, type Ledger } from '../ledger/index.js'
import { PlannerError, RouterError, planGraph, planNext, type DoneStep } from '../planner/index.js'
import { LIMITS, prompt } from '../prompts/index.js'
import { evaluateGraph, isOutbound, PolicyContextSchema, PolicyError, type GraphPass, type NodeDecision, type PolicyContext } from '../policy/index.js'
import { createTaintTracker } from '../taint/index.js'
import { RecipeError, type RecipeReplay, type Recipes } from '../recipes/index.js'
import { RetrieverError, type ToolRetriever } from '../retriever/index.js'
import { denied, unknownTask, wrongState } from './errors.js'
import { buildReadback, joinReadbacks } from './readback.js'
import type { TaskRecord, TaskStore } from './store.js'
import { cap, excerpt, summarizeResult } from './summary.js'

const MAX_CLARIFICATIONS = LIMITS.max_clarifications
/** ADR-0013: steering notes are stored as clarifications under this question, so they survive a restart. */
const STEERED = 'added while the task ran'
const MAX_STEERS = LIMITS.max_steers

export interface TaskRuntimeOptions {
  gateway: ModelGateway
  /** Should already hide capabilities of down tool servers (`withAvailability`). */
  retriever: ToolRetriever
  /** Should already refuse calls to down servers (`createLauncherInvoker`). */
  invoker: ToolInvoker
  ledger: Ledger
  checkpoints: CheckpointStore
  tasks: TaskStore
  emit?: (event: TaskEvent) => void
  /** Roots, org domains and the tier-2 mode. Read at each pass so a settings change applies to the next task. */
  policy?: () => unknown
  /** T-303. Absent means every request is planned. */
  recipes?: Recipes
  /** Defaults: a manager over the six specialists built from `gateway` and `retriever`. */
  agents?: { manager: Manager; specialists: readonly Specialist[] }
  now?: () => Date
  log?: Logger
  backoffMs?: number
  /** How long `cancel` waits for a running node to stop before it finalizes anyway. */
  cancelGraceMs?: number
  /** How long the answer step may take before the task finishes without a reply. Default 15 seconds. */
  replyTimeoutMs?: number
  /** ADR-0013: how many times a task may add steps after seeing results. Default 4; 0 turns the loop off. */
  maxRounds?: number
}

export interface TaskRuntime {
  /** `options.recipeId` starts the task from that recipe by id (trigger targets): no router, no planner. Not reachable over IPC. */
  submit(params: TaskSubmitParams, options?: { recipeId?: string }): { task_id: string }
  answer(params: { task_id: string; text: string }): TaskAck
  /** ADR-0013: a note added while the task runs; the next follow-up round plans with it. */
  steer(params: { task_id: string; text: string }): TaskAck
  confirm(params: TaskConfirmParams & { task_id: string }): TaskAck
  reject(params: { task_id: string }): Promise<TaskAck>
  resumeHuman(params: { task_id: string; node_id: string }): TaskAck
  cancel(params: { task_id: string }): Promise<TaskAck>
  saveRecipe(params: { task_id: string; name: string; method: TaskConfirmParams['method'] }): Promise<{ task_id: string; recipe: { id: string; name: string; version: number } }>
  status(params: { task_id: string }): TaskStatusResult
  list(params: { limit: number }): { tasks: TaskSummary[] }
  /** Picks unfinished tasks up after a restart. Waiting tasks stay waiting. */
  recover(): void
  /** Abort every unfinished task (the watchdog's kill switch reaching the daemon). */
  killSwitch(): Promise<number>
  /** Resolves when no task is planning or running. For tests and orderly shutdown. */
  idle(): Promise<void>
  /** Stops running work without recording an abort, so the next start resumes it. */
  stop(): Promise<void>
}

interface Live {
  abort: AbortController
  reason: 'cancelled' | 'kill_switch' | null
  work: Promise<void> | null
}

interface NodeView {
  decision: NodeDecision
  tier: Tier
  confirmation: 'auto' | 'notify' | 'confirm'
  /** The tool's dry-run answer or a run-time raise raised this node above the policy tier (ADR-0011). */
  floor?: TierFloor
  /** Set when the probe could not read the tool's tier, so the policy tier stands. */
  note?: string
}

const KNOWN_ERRORS = [RecipeError, PlannerError, RouterError, AgentError, GatewayError, TransportError, BudgetExceededError, RetrieverError, ExecutorError, PolicyError]

/**
 * A specialist fails hard on a tool outside its domain (no silent drop), so the
 * shared retriever is narrowed to the specialist's domains before it sees it.
 */
function scopedRetriever(id: SpecialistId, inner: ToolRetriever): ToolRetriever {
  return {
    index: (entries, opts) => inner.index(entries, opts),
    async retrieve(query, opts) {
      const turn = await inner.retrieve(query, opts)
      return { ...turn, tools: turn.tools.filter((tool) => tool.kind === 'core' || specialistOwns(id, tool.id)) }
    },
    async searchTools(query, opts) {
      return (await inner.searchTools(query, opts)).filter((hit) => specialistOwns(id, hit.id))
    },
  }
}

/** T-031: what goes to the model for the answer, and what comes back. */
const REPLY_CAPS = { result: LIMITS.result_chars, total: LIMITS.total_result_chars, reply: LIMITS.reply_chars, args: LIMITS.args_chars }

/** Capabilities whose results are personal content even when not tainted: clipboard, screen text, mail, documents, pages. */
const LOCAL_CONTENT_PREFIXES = ['util.clipboard.', 'gui.', 'comms.', 'docs.', 'browser.']

function keepsContentLocal(capability: Capability, result: ToolResult): boolean {
  if (result.untrusted || capability.untrusted_output) return true
  return LOCAL_CONTENT_PREFIXES.some((prefix) => capability.id.startsWith(prefix))
}

/** Field names, item counts and value types; never a value. */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) return { items: value.length }
  if (typeof value !== 'object' || value === null) return typeof value
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, Array.isArray(item) ? { items: item.length } : item === null ? 'null' : typeof item]),
  )
}

function safeJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

/** ADR-0013: steps added after seeing results carry `more<round>.`, so the round count lives in the graph itself. */
const ROUND_PREFIX = /^more(\d+)\./

function roundsOf(graph: TaskGraph): number {
  let rounds = 0
  for (const node of graph.nodes) {
    const round = ROUND_PREFIX.exec(node.id)?.[1]
    if (round !== undefined) rounds = Math.max(rounds, Number(round))
  }
  return rounds
}

/**
 * A long result keeps its start and its end: a failing command prints its error last. The marker says how much was
 * left out and counts toward `max`, so the cap holds exactly.
 */
function clip(text: string, max: number): { text: string; omitted: number } {
  if (text.length <= max) return { text, omitted: 0 }
  let marker = ''
  let room = max
  for (let i = 0; i < 2; i += 1) {
    marker = ` …[${text.length - room} characters omitted]… `
    room = max - marker.length
  }
  if (room <= 0) return { text: text.slice(0, max), omitted: text.length - max }
  const head = Math.ceil(room * 0.6)
  return { text: `${text.slice(0, head)}${marker}${text.slice(text.length - (room - head))}`, omitted: text.length - room }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function capTargets(targets: readonly string[]): string[] {
  return targets.slice(0, CAPS.targets).map((target) => excerpt(target, CAPS.target))
}

function isTerminal(state: TaskState): boolean {
  return TERMINAL_TASK_STATES.includes(state)
}

export function createTaskRuntime(options: TaskRuntimeOptions): TaskRuntime {
  const { gateway, retriever, invoker, ledger, checkpoints, tasks } = options
  const log = options.log ?? createLogger()
  const now = options.now ?? (() => new Date())
  const recipes = options.recipes
  const cancelGraceMs = options.cancelGraceMs ?? 2000
  const replyTimeoutMs = options.replyTimeoutMs ?? LIMITS.reply_timeout_ms
  const lives = new Map<string, Live>()
  // Run-time raises (a tool refused with a higher required_tier), by task then node. Kept for the life of the
  // process: after a restart the tool refuses again and the raise is rediscovered, never skipped.
  const raises = new Map<string, Map<string, TierFloor>>()
  // What each step of a live task returned, across confirmations and rounds, so the next step and the reply see
  // the whole task. Memory only, never stored, and dropped when the task ends; a restart starts it empty.
  const results = new Map<string, Map<string, Action>>()
  const maxRounds = options.maxRounds ?? LIMITS.max_rounds
  // Tasks with a steering note the follow-up has not planned with yet.
  const steered = new Set<string>()
  let stopping = false

  const specialists: Specialist[] = options.agents
    ? [...options.agents.specialists]
    : SPECIALIST_IDS.map((id) => createSpecialist({ id, retriever: scopedRetriever(id, retriever), gateway, log }))
  const specialistById = new Map<SpecialistId, Specialist>(specialists.map((item) => [item.id, item]))
  const manager = options.agents?.manager ?? createManager({ gateway, specialists, log })

  // --- events ---------------------------------------------------------------

  function emit<T extends TaskEvent['type']>(type: T, payload: Omit<Extract<TaskEvent, { type: T }>['payload'], 'at' | 'task_id'>, taskId: string): void {
    const frame = { type, payload: { ...payload, task_id: taskId, at: now().toISOString() } }
    // Redact, then validate: the strict, capped schema is the last gate before a subscriber sees anything.
    const parsed = TaskEventSchema.safeParse(redact(structuredClone(frame)))
    if (!parsed.success) {
      log.error('runtime.event.invalid', { type, taskId })
      return
    }
    try {
      options.emit?.(parsed.data)
    } catch {
      log.error('runtime.event.subscriber_failed', { type, taskId })
    }
  }

  // --- helpers --------------------------------------------------------------

  function mustGet(taskId: string): TaskRecord {
    const found = tasks.get(taskId)
    if (!found) throw unknownTask()
    return found
  }

  function patch(taskId: string, changes: Parameters<TaskStore['update']>[1]): TaskRecord {
    if (changes.state && isTerminal(changes.state)) {
      results.delete(taskId)
      steered.delete(taskId)
    }
    return tasks.update(taskId, changes, now().toISOString())
  }

  /** ADR-0014: the router and the planners run on `fast` and `reason`; both models must be trusted. */
  function plannerTrusted(): boolean {
    return (['fast', 'reason'] as const).every((alias) => gateway.trusted?.(alias) ?? true)
  }

  function policyFor(rec: TaskRecord): PolicyContext {
    const base = PolicyContextSchema.parse(options.policy?.() ?? {})
    // A schedule or an event has no user at the keyboard, and an untrusted model's plan gets a human at every
    // tier 2 step: tier 2 asks instead of notifying.
    return rec.source === 'schedule' || rec.source === 'event' || !plannerTrusted() ? { ...base, tier2Mode: 'ask' } : base
  }

  /** ADR-0014: an untrusted model may not plan a tier 3 step at all. Refuses the task and says why; true when refused. */
  function refusedForTrust(taskId: string, graph: TaskGraph, context: PolicyContext, probes: ReadonlyMap<string, NodeProbe>): boolean {
    if (plannerTrusted()) return false
    const views = viewsOf(graph, passFor(graph, context), context, probes, taskId)
    if (![...views.values()].some((view) => view.tier >= 3)) return false
    const reason = 'the planning model is not on the trusted list, so it cannot plan a tier 3 step'
    log.info('runtime.refused.untrusted_model', { taskId })
    patch(taskId, { state: 'refused', pending: [], reason })
    emit('task.refused', { reason }, taskId)
    return true
  }

  function viewsOf(graph: TaskGraph, pass: GraphPass, context: PolicyContext, probes: ReadonlyMap<string, NodeProbe> = new Map(), taskId?: string): Map<string, NodeView> {
    const out = new Map<string, NodeView>()
    for (const decision of pass.decisions) {
      const node = graph.nodes.find((item) => item.id === decision.nodeId)
      // Same rule as the executor: a planner hint may raise the tier, never lower it. So may a tool's answer.
      const hinted: Tier = node?.risk_tier !== undefined && node.risk_tier > decision.tier ? node.risk_tier : decision.tier
      const floor = floorOf(probes.get(decision.nodeId)?.floor, taskId ? raises.get(taskId)?.get(decision.nodeId) : undefined)
      const tier: Tier = floor && floor.tier > hinted ? floor.tier : hinted
      const confirmation = tier >= 3 ? 'confirm' : tier === 2 ? (context.tier2Mode === 'ask' ? 'confirm' : 'notify') : 'auto'
      const note = probes.get(decision.nodeId)?.note
      out.set(decision.nodeId, { decision, tier, confirmation, ...(floor ? { floor } : {}), ...(note ? { note } : {}) })
    }
    return out
  }

  function floorOf(...floors: Array<TierFloor | undefined>): TierFloor | undefined {
    const present = floors.filter((item): item is TierFloor => item !== undefined)
    if (present.length === 0) return undefined
    return {
      tier: Math.max(...present.map((item) => item.tier)) as Tier,
      triggers: [...new Set(present.flatMap((item) => [...item.triggers]))],
    }
  }

  /** ADR-0011: dry-run every node that can mutate, so the first confirmation already shows the tool's real tier. */
  async function probe(taskId: string, graph: TaskGraph, context: PolicyContext, signal: AbortSignal): Promise<Map<string, NodeProbe>> {
    return probeGraph({ taskId, graph, context, invoke: invoker, store: checkpoints, signal, log })
  }

  function floorsFor(taskId: string, probes: ReadonlyMap<string, NodeProbe>): Map<string, TierFloor> {
    const out = new Map<string, TierFloor>()
    const ids = new Set([...probes.keys(), ...(raises.get(taskId)?.keys() ?? [])])
    for (const id of ids) {
      const floor = floorOf(probes.get(id)?.floor, raises.get(taskId)?.get(id))
      if (floor) out.set(id, floor)
    }
    return out
  }

  function passFor(graph: TaskGraph, context: PolicyContext): GraphPass {
    return evaluateGraph(graph.nodes.map((node) => ({ id: node.id, capability: node.capability, args: node.args })), context)
  }

  function intentOf(rec: TaskRecord): string {
    if (rec.clarifications.length === 0) return rec.text
    const extra = rec.clarifications.map((item) => `Clarification (${item.question}): ${item.answer}`)
    return [rec.text, ...extra].join('\n')
  }

  /**
   * Event payloads (email subjects, file names, calendar titles) reach the task as tagged
   * fingerprints in the checkpoint, exactly where the executor's tracker restores them, so the
   * T-016 gate holds a tier 2+ argument derived from them. Their text is never stored or planned on.
   */
  function registerUntrusted(taskId: string, items: TaskSubmitParams['untrusted']): void {
    if (!items || items.length === 0) return
    const tracker = createTaintTracker({ fragments: true })
    for (const item of items) {
      const tagged = tracker.tag({ source: item.source, label: item.label, text: item.text })
      const stored = tracker.snapshot().find((snapshot) => snapshot.id === tagged.id)
      if (stored) checkpoints.putTaint(taskId, stored)
    }
  }

  function begin(taskId: string, step: (live: Live) => Promise<void>): void {
    const live: Live = { abort: new AbortController(), reason: null, work: null }
    lives.set(taskId, live)
    live.work = (async () => {
      try {
        await step(live)
      } catch (error) {
        if (live.abort.signal.aborted || stopping) return
        failTask(taskId, error)
      } finally {
        if (lives.get(taskId) === live) live.work = null
      }
    })()
  }

  function failTask(taskId: string, error: unknown): void {
    const rec = tasks.get(taskId)
    if (!rec || isTerminal(rec.state)) return
    const known = KNOWN_ERRORS.some((type) => error instanceof type)
    // Known components throw fixed sentences. Anything else may carry content, so it is not repeated.
    const reason = known && error instanceof Error ? excerpt(error.message, CAPS.detail) : 'the task failed unexpectedly'
    const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null
    patch(taskId, { state: 'failed', reason, pending: [] })
    log.error('runtime.task.failed', { taskId, code })
    emit('task.failed', { reason, error_code: code, node_id: null }, taskId)
  }

  function ack(taskId: string): TaskAck {
    return { task_id: taskId, state: mustGet(taskId).state }
  }

  // --- planning ---------------------------------------------------------------

  function mergeGraphs(parts: ReadonlyArray<{ id: SpecialistId; graph: TaskGraph }>): TaskGraph {
    const [only] = parts
    if (parts.length === 1 && only) return only.graph
    const nodes: TaskGraph['nodes'] = []
    let previousSinks: string[] = []
    for (const part of parts) {
      const prefix = (id: string): string => `${part.id}.${id}`
      const referenced = new Set(part.graph.nodes.flatMap((node) => node.depends_on))
      for (const node of part.graph.nodes) {
        // Handoffs run in the order the manager chose; this part starts after the previous one finishes.
        const roots = node.depends_on.length === 0 ? previousSinks : []
        nodes.push({ ...node, id: prefix(node.id), depends_on: [...node.depends_on.map(prefix), ...roots] })
      }
      previousSinks = part.graph.nodes.filter((node) => !referenced.has(node.id)).map((node) => prefix(node.id))
    }
    return parseGraph({ nodes })
  }

  async function planDirect(intent: string, signal: AbortSignal): Promise<TaskGraph> {
    const turn = await retriever.retrieve(intent, { signal })
    const capabilities: Capability[] = []
    const descriptions: Record<string, string> = {}
    for (const tool of turn.tools) {
      if (tool.kind !== 'capability') continue
      capabilities.push(tool.capability)
      descriptions[tool.id] = tool.description
    }
    return planGraph({ intent, capabilities, descriptions, signal }, gateway)
  }

  type Planned = { kind: 'graph'; graph: TaskGraph; path: 'direct' | 'specialists' } | { kind: 'stopped' }

  /** Router, then a single-step plan or the manager's handoffs. Ends the task itself when it asks, refuses or is aborted. */
  async function routeAndPlan(rec: TaskRecord, signal: AbortSignal, ends: boolean): Promise<Planned> {
    const taskId = rec.taskId
    const intent = intentOf(rec)
    const routed = await manager.route({ intent }, signal)
    if (signal.aborted) return { kind: 'stopped' }
    const route = routed.route
    if (route.disposition === 'ambiguous') {
      if (!ends) return { kind: 'stopped' }
      if (rec.clarifications.filter((item) => item.question !== STEERED).length >= MAX_CLARIFICATIONS) {
        patch(taskId, { state: 'refused', reason: 'the request is still ambiguous after repeated questions' })
        emit('task.refused', { reason: 'the request is still ambiguous after repeated questions' }, taskId)
        return { kind: 'stopped' }
      }
      const question = excerpt(route.question, CAPS.question)
      patch(taskId, { state: 'needs_input', question })
      emit('task.needs_input', { question }, taskId)
      return { kind: 'stopped' }
    }
    if (route.disposition === 'unsafe') {
      if (ends) {
        patch(taskId, { state: 'refused', reason: 'the request was classified as unsafe' })
        emit('task.refused', { reason: 'the request was classified as unsafe' }, taskId)
      }
      return { kind: 'stopped' }
    }
    if (route.disposition === 'single_step') {
      return { kind: 'graph', graph: await planDirect(intent, signal), path: 'direct' }
    }
    const parts: Array<{ id: SpecialistId; graph: TaskGraph }> = []
    for (const handoff of routed.trace.handoffs) {
      const specialist = specialistById.get(handoff.to)
      if (!specialist) throw new AgentError('E_UNSUPPORTED', 'specialist is not registered')
      try {
        const planned = await specialist.plan(intent, { signal, context: policyFor(rec) })
        parts.push({ id: handoff.to, graph: planned.graph })
      } catch (error) {
        // One specialist with nothing to do must not drop the others' steps.
        if (error instanceof PlannerError && error.code === 'E_NO_STEPS') continue
        throw error
      }
    }
    if (parts.length === 0) throw new PlannerError('E_NO_STEPS', 'the plan has no steps')
    return { kind: 'graph', graph: mergeGraphs(parts), path: 'specialists' }
  }

  function announcePlan(taskId: string, graph: TaskGraph, path: 'recipe' | 'direct' | 'specialists', context: PolicyContext, probes: ReadonlyMap<string, NodeProbe> = new Map()): void {
    const pass = passFor(graph, context)
    const views = viewsOf(graph, pass, context, probes, taskId)
    emit(
      'task.plan',
      {
        source: path === 'recipe' ? 'recipe' : 'planner',
        path,
        nodes: graph.nodes.map((node) => {
          const view = views.get(node.id)
          if (!view) throw new PolicyError('policy pass dropped a node')
          return {
            node_id: node.id,
            capability_id: node.capability.id,
            tier: view.tier,
            base_tier: view.decision.baseTier,
            depends_on: node.depends_on,
            escalations: [...new Set([...view.decision.escalations, ...(view.floor?.triggers ?? [])])].map(String).concat(view.note ? ['probe_unavailable'] : []),
            targets: capTargets(view.decision.targets),
            confirmation: view.confirmation,
            voice_can_approve: view.tier < 3 && view.confirmation === 'confirm',
            readback: buildReadback({ capabilityId: node.capability.id, args: node.args }),
          }
        }),
        notifications: pass.notifications.map((item) => ({ node_id: item.nodeId, tier: item.tier, targets: capTargets(item.targets) })),
        confirmations: pass.confirmations.map((item) => item.nodeId),
      },
      taskId,
    )
  }

  /** T-031: the plan came back empty, so the model answers the request itself. Nothing runs and nothing is stored. */
  async function answerDirectly(rec: TaskRecord, signal: AbortSignal): Promise<void> {
    const taskId = rec.taskId
    let reply: string | undefined
    try {
      const domains = new Set<string>()
      try {
        const turn = await retriever.retrieve(intentOf(rec), { signal })
        for (const tool of turn.tools) if (tool.kind === 'capability') domains.add(tool.id.split('.').slice(0, 2).join('.'))
      } catch {
        // The list is a hint; the answer does not depend on it.
      }
      if (domains.size === 0) for (const id of SPECIALIST_IDS) domains.add(id)
      const completion = await gateway.complete(
        'fast',
        {
          ...prompt('runtime_direct_answer'),
          request: intentOf(rec),
          domains: [...domains].slice(0, 40),
        },
        { record_content: false, signal: AbortSignal.any([signal, AbortSignal.timeout(replyTimeoutMs)]) },
      )
      const text = typeof completion.output === 'string' ? completion.output.trim().slice(0, REPLY_CAPS.reply).trim() : ''
      reply = text === '' ? undefined : text
    } catch (error) {
      if (signal.aborted || stopping) return
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null
      log.error('runtime.reply.failed', { taskId, code })
    }
    if (signal.aborted || stopping) return
    if (!reply) {
      const reason = 'nothing to do for this request'
      patch(taskId, { state: 'failed', pending: [], reason })
      emit('task.failed', { reason, error_code: null, node_id: null }, taskId)
      return
    }
    patch(taskId, { state: 'succeeded', pending: [], resumed: [], reason: null, question: null })
    emit('task.finished', { nodes: [], reply }, taskId)
  }

  async function planTask(taskId: string, live: Live): Promise<void> {
    const rec = mustGet(taskId)
    const signal = live.abort.signal
    let graph: TaskGraph
    let path: 'recipe' | 'direct' | 'specialists'

    let replay: RecipeReplay | null = null
    if (rec.recipe) {
      if (!recipes) throw new RecipeError('E_UNSUPPORTED', 'recipes are not enabled')
      replay = await recipes.run(rec.recipe.id)
    } else if (recipes) {
      replay = await recipes.beforePlan({ intent: intentOf(rec), signal })
    }
    if (replay) {
      graph = parseGraph(replay.graph)
      path = 'recipe'
      patch(taskId, { recipe: { id: replay.recipe.id, name: replay.recipe.name, version: replay.recipe.version } })
    } else {
      let planned: Planned
      try {
        planned = await routeAndPlan(rec, signal, true)
      } catch (error) {
        if (error instanceof PlannerError && error.code === 'E_NO_STEPS') return answerDirectly(rec, signal)
        throw error
      }
      if (planned.kind === 'stopped') return
      graph = planned.graph
      path = planned.path
    }
    if (signal.aborted) return
    // Whole graph, before any node runs. A graph the policy cannot read fails the task here.
    const context = policyFor(rec)
    passFor(graph, context)
    patch(taskId, { graph, planPath: path, state: 'running', question: null })
    const probes = await probe(taskId, graph, context, signal)
    if (signal.aborted) return
    // A recipe was saved by the user from a finished run; only a fresh plan is checked against the model's trust.
    if (path !== 'recipe' && refusedForTrust(taskId, graph, context, probes)) return
    announcePlan(taskId, graph, path, context, probes)
    await execute(taskId, live, probes)
  }

  // --- execution --------------------------------------------------------------

  function approverFor(tier: Tier, method: Approval['method'] | undefined): 'user' | 'auto' | 'voice' {
    if (tier >= 3) {
      // The ledger schema would accept `voice` here; the runtime does not.
      if (method !== 'click' && method !== 'key') throw new RpcFailure('E_DENIED', 'tier 3 approval requires a click or a key press')
      return 'user'
    }
    if (method === 'voice') return 'voice'
    if (method === 'click' || method === 'key') return 'user'
    return 'auto'
  }

  interface Action {
    args: Record<string, unknown>
    result: ToolResult | null
    rung: Rung
  }

  async function execute(taskId: string, live: Live, probed?: ReadonlyMap<string, NodeProbe>): Promise<void> {
    const rec = mustGet(taskId)
    if (!rec.graph) throw new ExecutorError('task has no plan')
    let graph: TaskGraph = rec.graph
    const context = policyFor(rec)
    // Probed once per plan; a confirmation, a resume or a recovery probes again, so the answer is never stale.
    let probes = probed ?? (await probe(taskId, graph, context, live.abort.signal))
    if (live.abort.signal.aborted) return
    let views = viewsOf(graph, passFor(graph, context), context, probes, taskId)
    const methods = new Map(rec.approvals.map((item) => [item.nodeId, item.method]))
    const started = new Set<string>()
    const actions = results.get(taskId) ?? new Map<string, Action>()
    results.set(taskId, actions)
    if (rec.state !== 'running') patch(taskId, { state: 'running', pending: [] })

    const observedInvoker: ToolInvoker = {
      async invoke(call: ToolCall) {
        const node = graph.nodes.find((item) => item.id === call.nodeId)
        if (!call.dryRun && !started.has(call.nodeId) && node) {
          started.add(call.nodeId)
          emit('task.node_started', { node_id: node.id, capability_id: node.capability.id, tier: views.get(node.id)?.tier ?? node.capability.tier }, taskId)
        }
        const raw = await invoker.invoke(call)
        if (!call.dryRun) {
          const parsed = ToolResultSchema.safeParse(raw)
          // The ledger records what the plan asked, not the harness's own grant fields added to the call.
          actions.set(call.nodeId, { args: node?.args ?? call.args, result: parsed.success ? parsed.data : null, rung: call.rung })
        }
        return raw
      },
    }

    // The executor checkpoints a node exactly when it is settled, so that is where the ledger row
    // and the node_finished event are written: a crash after the checkpoint cannot lose either.
    const observedStore: CheckpointStore = {
      load: (id) => checkpoints.load(id),
      putNode(id, node: StoredNode) {
        checkpoints.putNode(id, node)
        if (node.status === 'waiting_human') return
        settle(graph, node, actions.get(node.nodeId), methods.get(node.nodeId), taskId)
      },
      setStatus: (id, status) => checkpoints.setStatus(id, status),
      loadTaint: (id) => checkpoints.loadTaint(id),
      putTaint: (id, snapshot) => checkpoints.putTaint(id, snapshot),
      loadWaits: (id) => checkpoints.loadWaits(id),
      putWait: (id, wait) => checkpoints.putWait(id, wait),
      clearWait: (id, nodeId) => checkpoints.clearWait(id, nodeId),
      close: () => {},
    }

    // A recipe that no longer fits is marked stale by the wrapper, then this plans afresh. Only when
    // nothing has committed yet: a new graph would run its own nodes again under new ids.
    // From the stored record, not memory: a task resumed after a restart still knows its recipe.
    const replay: RecipeReplay | undefined = rec.recipe
      ? { graph, recipe: { id: rec.recipe.id, name: rec.recipe.name ?? '', version: rec.recipe.version ?? 0 }, params: {} }
      : undefined
    const plannerReplan: ReplanHook = async (request) => {
      if (request.completedNodeIds.length > 0) return null
      let fresh: Planned
      try {
        fresh = await routeAndPlan(mustGet(taskId), live.abort.signal, false)
      } catch (error) {
        // Nothing to re-plan into: the replay's own failure stands, with its own reason.
        if (error instanceof PlannerError && error.code === 'E_NO_STEPS') return null
        throw error
      }
      if (fresh.kind !== 'graph') return null
      passFor(fresh.graph, context)
      graph = fresh.graph
      raises.delete(taskId)
      probes = await probe(taskId, graph, context, live.abort.signal)
      views = viewsOf(graph, passFor(graph, context), context, probes, taskId)
      patch(taskId, { graph, planPath: fresh.path, replans: mustGet(taskId).replans + 1 })
      announcePlan(taskId, graph, fresh.path, context, probes)
      return fresh.graph
    }

    const result = await runGraph({
      taskId,
      graph,
      ...(replay && recipes ? { replan: recipes.wrapReplan(replay, plannerReplan) } : {}),
      store: observedStore,
      invoke: observedInvoker,
      policy: context,
      approvals: rec.approvals,
      // Read through a getter: a re-plan replaces the probes, and a raise adds to the task's floors.
      get floors() {
        return floorsFor(taskId, probes)
      },
      signal: live.abort.signal,
      humanSignals: rec.resumed.map((nodeId) => ({ nodeId, action: 'resume' as const })),
      backoffMs: options.backoffMs ?? 0,
      log,
    })
    if (stopping) return
    await settleRun(taskId, graph, views, result, live, actions)
    if (result.status === 'failed' && replay && recipes) recipes.markStale(replay.recipe.id, 'the replay failed')
  }

  function settle(graph: TaskGraph, node: StoredNode, action: Action | undefined, method: Approval['method'] | undefined, taskId: string): void {
    const planned = graph.nodes.find((item) => item.id === node.nodeId)
    if (!planned) return
    const rung: Rung | undefined = node.rung ?? action?.rung ?? planned.capability.rungs[0]
    if (!rung) return
    const approver = approverFor(node.tier, method)
    ledger.append({
      timestamp: now().toISOString(),
      node: ledgerNode(taskId, node.nodeId),
      tool: planned.capability.id,
      args: action?.args ?? planned.args,
      result: action?.result ?? { failed: node.errorCode },
      rung,
      tier: node.tier,
      approver,
    })
    emit(
      'task.node_finished',
      {
        node_id: node.nodeId,
        capability_id: planned.capability.id,
        status: node.status === 'succeeded' ? 'succeeded' : 'failed',
        tier: node.tier,
        rung,
        undo_handle: node.undoHandle === null ? null : cap(node.undoHandle, 500),
        summary: action?.result ? summarizeResult(action.result) : null,
      },
      taskId,
    )
  }

  /**
   * T-025: a send the tool cannot prove was not delivered comes back raised with the `resend` trigger. The read-back
   * says so first, in plain words, so a yes means "send it again", never "send it".
   */
  function readbackFor(node: TaskGraph['nodes'][number], hold: PendingConfirmation): string {
    const plain = buildReadback({ capabilityId: node.capability.id, args: node.args })
    return hold.raised?.triggers.includes('resend') ? `This message may already have been sent. Send it again? ${plain}` : plain
  }

  function pendingViews(graph: TaskGraph, views: Map<string, NodeView>, holds: readonly PendingConfirmation[]): PendingConfirmationView[] {
    return holds.map((hold) => {
      const node = graph.nodes.find((item) => item.id === hold.nodeId)
      const decision = views.get(hold.nodeId)?.decision
      return {
        node_id: hold.nodeId,
        capability_id: node?.capability.id ?? '',
        tier: hold.tier,
        targets: capTargets(hold.targets.length > 0 ? hold.targets : (decision?.targets ?? [])),
        readback: node ? readbackFor(node, hold) : '',
        voice_can_approve: hold.voiceCanApprove && hold.tier < 3,
        taint_sources: (hold.sources ?? []).map((source) => ({ id: source.id, source: source.source, label: excerpt(source.label, CAPS.label) })),
      }
    })
  }

  /**
   * T-031: one short answer from this run's tool results. The results live in `actions` for the life of the run
   * and go nowhere but the model call (`record_content: false`). Any failure means no reply; the task still succeeded.
   */
  /**
   * The steps that succeeded, as the model may see them. Private or untrusted content (mail, documents, pages,
   * clipboard, screen text) stays on the device: the model sees field names and counts only, so it can neither
   * leak it nor be steered by it, nor take an argument from it.
   */
  function doneSteps(graph: TaskGraph, result: RunResult, actions: ReadonlyMap<string, Action>): { steps: DoneStep[]; readSucceeded: boolean } {
    const succeeded = new Set(result.outcomes.filter((outcome) => outcome.status === 'succeeded').map((outcome) => outcome.nodeId))
    const steps: DoneStep[] = []
    let readSucceeded = false
    let budget = REPLY_CAPS.total
    // Newest first, so a later round is never starved by the steps before it; shown in plan order.
    for (const planned of [...graph.nodes].reverse()) {
      const done = actions.get(planned.id)?.result
      if (!succeeded.has(planned.id) || !done?.ok) continue
      if (planned.capability.tier === 0) readSucceeded = true
      if (done.after === null || done.after === undefined || budget <= 0) continue
      const local = keepsContentLocal(planned.capability, done) || /"untrusted":\s*true/.test(safeJson(done.after) ?? '')
      const full = safeJson(local ? shapeOf(done.after) : done.after)
      if (full === undefined) continue
      const { text, omitted } = clip(full, Math.min(REPLY_CAPS.result, budget))
      budget -= text.length
      const args = (safeJson(planned.args) ?? '{}').slice(0, REPLY_CAPS.args)
      steps.push({
        capability_id: planned.capability.id,
        args,
        after: text,
        ...(omitted > 0 ? { omitted_chars: omitted } : {}),
        ...(local ? { content: 'shape_only' as const } : {}),
      })
    }
    return { steps: steps.reverse(), readSucceeded }
  }

  /**
   * T-031: one short answer from this run's tool results. The results live in memory for the life of the task
   * and go nowhere but the model call (`record_content: false`). Any failure means no reply; the task still succeeded.
   */
  async function composeReply(taskId: string, steps: readonly DoneStep[], live: Live): Promise<string | undefined> {
    try {
      const signal = AbortSignal.any([live.abort.signal, AbortSignal.timeout(replyTimeoutMs)])
      const completion = await gateway.complete(
        'fast',
        {
          ...prompt('runtime_reply'),
          request: intentOf(mustGet(taskId)),
          results: steps.map(({ capability_id, after, content }) => ({ capability_id, after, ...(content ? { content } : {}) })),
        },
        { record_content: false, signal },
      )
      const text = typeof completion.output === 'string' ? completion.output.trim().slice(0, REPLY_CAPS.reply).trim() : ''
      return text === '' ? undefined : text
    } catch (error) {
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null
      log.error('runtime.reply.failed', { taskId, code })
      return undefined
    }
  }

  type FollowUp = { kind: 'done'; reply: string | undefined } | { kind: 'more'; graph: TaskGraph }

  /**
   * ADR-0013. After a run that read something, one model call either answers or plans the steps the results now
   * make possible. It replaces the reply call, so a task that is finished costs no extra call. A recipe replay, the
   * round cap or any failure of the step planner falls back to the plain reply.
   */
  async function followUp(taskId: string, graph: TaskGraph, result: RunResult, live: Live, actions: ReadonlyMap<string, Action>): Promise<FollowUp> {
    const { steps, readSucceeded } = doneSteps(graph, result, actions)
    // A steering note gets its round even when nothing was read: the user asked for more.
    const steer = steered.has(taskId)
    if (!steer && (!readSucceeded || steps.length === 0)) return { kind: 'done', reply: undefined }
    const rec = mustGet(taskId)
    if (rec.recipe || roundsOf(graph) >= maxRounds) {
      return { kind: 'done', reply: steps.length > 0 ? await composeReply(taskId, steps, live) : undefined }
    }
    steered.delete(taskId)
    try {
      const signal = AbortSignal.any([live.abort.signal, AbortSignal.timeout(replyTimeoutMs * 2)])
      const intent = intentOf(rec)
      const turn = await retriever.retrieve(intent, { signal })
      const capabilities: Capability[] = []
      const descriptions: Record<string, string> = {}
      for (const tool of turn.tools) {
        if (tool.kind !== 'capability') continue
        capabilities.push(tool.capability)
        descriptions[tool.id] = tool.description
      }
      const next = await planNext({ intent, capabilities, descriptions, done: steps, signal }, gateway)
      return next.kind === 'more' ? next : { kind: 'done', reply: next.reply }
    } catch (error) {
      if (live.abort.signal.aborted) return { kind: 'done', reply: undefined }
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : null
      log.error('runtime.next_step.failed', { taskId, code })
      return { kind: 'done', reply: steps.length > 0 ? await composeReply(taskId, steps, live) : undefined }
    }
  }

  /**
   * ADR-0013. The new steps join the task's graph under `more<round>.` ids, after everything that ran. The whole
   * graph then takes the same path as a first plan: policy pass, probe, announce, and the executor, which skips the
   * checkpointed nodes and holds the new ones for confirmation and taint like any other.
   */
  async function continueWith(taskId: string, graph: TaskGraph, added: TaskGraph, live: Live): Promise<void> {
    const round = roundsOf(graph) + 1
    const id = (nodeId: string): string => `more${round}.${nodeId}`
    const fresh = new Set(added.nodes.map((node) => node.id))
    const merged = parseGraph({
      nodes: [
        ...graph.nodes,
        // A dependency on a step that already ran is met; only the new steps order each other.
        ...added.nodes.map((node) => ({ ...node, id: id(node.id), depends_on: node.depends_on.filter((dep) => fresh.has(dep)).map(id) })),
      ],
    })
    const rec = mustGet(taskId)
    const context = policyFor(rec)
    passFor(merged, context)
    patch(taskId, { graph: merged })
    checkpoints.setStatus(taskId, 'running')
    log.info('runtime.next_step.planned', { taskId, round, added: added.nodes.length })
    const probes = await probe(taskId, merged, context, live.abort.signal)
    if (live.abort.signal.aborted || stopping) return
    if (refusedForTrust(taskId, merged, context, probes)) return
    announcePlan(taskId, merged, rec.planPath ?? 'direct', context, probes)
    await execute(taskId, live, probes)
  }

  async function settleRun(taskId: string, graph: TaskGraph, views: Map<string, NodeView>, result: RunResult, live: Live, actions: ReadonlyMap<string, Action>): Promise<void> {
    const next = result.status === 'succeeded' ? await followUp(taskId, graph, result, live, actions) : undefined
    if (stopping) return
    if (next?.kind === 'more') {
      const cur = tasks.get(taskId)
      if (!cur || isTerminal(cur.state) || live.abort.signal.aborted) return
      raises.delete(taskId)
      await continueWith(taskId, graph, next.graph, live)
      return
    }
    const reply = next?.reply
    const cur = tasks.get(taskId)
    if (!cur || isTerminal(cur.state)) return
    const waitingIds = new Set((result.waiting ?? []).map((item) => item.nodeId))
    const resumed = cur.resumed.filter((id) => waitingIds.has(id))
    const nodes = result.outcomes.map((outcome) => ({ node_id: outcome.nodeId, status: outcome.status, undo_handle: outcome.undoHandle === null ? null : cap(outcome.undoHandle, 500) }))

    if (result.status === 'succeeded' || result.status === 'failed' || result.status === 'aborted') raises.delete(taskId)
    if (result.status === 'succeeded') {
      patch(taskId, { state: 'succeeded', pending: [], resumed: [], reason: null })
      emit('task.finished', { nodes, ...(reply ? { reply } : {}) }, taskId)
    } else if (result.status === 'failed') {
      const failed = result.outcomes.find((outcome) => outcome.status === 'failed')
      const reason = 'a node failed and the plan could not continue'
      patch(taskId, { state: 'failed', pending: [], resumed: [], reason })
      emit('task.failed', { reason, error_code: failed?.errorCode ?? null, node_id: failed?.nodeId ?? null }, taskId)
    } else if (result.status === 'aborted') {
      finalizeAborted(taskId, live.reason ?? 'cancelled')
    } else if (result.status === 'needs_confirmation') {
      // A tool's refusal raised these nodes. The approval they held covered the lower tier, so it is dropped and
      // the raise is remembered: the next run holds the node at the new tier until the user answers again.
      const raisedIds = new Set<string>()
      for (const hold of result.confirmations) {
        if (!hold.raised) continue
        raisedIds.add(hold.nodeId)
        const forTask = raises.get(taskId) ?? new Map<string, TierFloor>()
        forTask.set(hold.nodeId, floorOf(forTask.get(hold.nodeId), hold.raised) ?? hold.raised)
        raises.set(taskId, forTask)
      }
      const pending = pendingViews(graph, views, result.confirmations)
      patch(taskId, {
        state: 'needs_confirmation',
        pending,
        resumed,
        ...(raisedIds.size > 0 ? { approvals: cur.approvals.filter((item) => !raisedIds.has(item.nodeId)) } : {}),
      })
      for (const hold of result.confirmations) recordHold(taskId, graph, hold)
      for (const item of pending) {
        emit('task.needs_confirmation', { ...item, preview: { targets: [...item.targets], escalations: (views.get(item.node_id)?.decision.escalations ?? []).map(String) } }, taskId)
      }
    } else {
      patch(taskId, { state: 'waiting_human', pending: [], resumed })
      for (const wait of result.waiting ?? []) {
        emit('task.needs_human', { node_id: wait.nodeId, reason: wait.reason, detail: excerpt(wait.detail, CAPS.detail) }, taskId)
      }
    }
  }

  /**
   * A hold for tainted input ran nothing; the ledger still records it, with the source and label and never the text.
   * An outbound node is held for everything the task has read (ADR-0012), not for its own arguments.
   */
  function recordHold(taskId: string, graph: TaskGraph, hold: PendingConfirmation): void {
    if (!hold.sources || hold.sources.length === 0) return
    const node = graph.nodes.find((item) => item.id === hold.nodeId)
    const rung = node?.capability.rungs[0]
    if (!node || !rung) return
    ledger.append({
      timestamp: now().toISOString(),
      node: ledgerNode(taskId, node.id),
      tool: node.capability.id,
      args: { ...node.args, held: { reason: isOutbound(node.capability.id, node.args) ? 'tainted_task' : 'tainted_argument', sources: hold.sources.map((item) => ({ source: item.source, label: item.label })) } },
      result: { held: 'needs_confirmation' },
      rung,
      tier: hold.tier,
      approver: 'auto',
    })
  }

  function finalizeAborted(taskId: string, reason: 'cancelled' | 'rejected' | 'kill_switch'): void {
    const rec = tasks.get(taskId)
    if (!rec || isTerminal(rec.state)) return
    if (rec.graph) {
      const saved = checkpoints.load(taskId)
      if (saved.status !== 'succeeded' && saved.status !== 'failed') checkpoints.setStatus(taskId, 'aborted')
      for (const wait of checkpoints.loadWaits(taskId)) checkpoints.clearWait(taskId, wait.nodeId)
    }
    patch(taskId, { state: 'aborted', pending: [], resumed: [], reason })
    emit('task.aborted', { reason }, taskId)
  }

  async function abortTask(taskId: string, reason: 'cancelled' | 'rejected' | 'kill_switch'): Promise<void> {
    const rec = tasks.get(taskId)
    if (!rec || isTerminal(rec.state)) return
    const live = lives.get(taskId)
    if (live) {
      if (reason !== 'rejected') live.reason = reason
      live.abort.abort()
      if (live.work) await Promise.race([live.work, sleep(cancelGraceMs)])
    }
    // Idle tasks (waiting for the user) have no work to stop; a stuck node is finalized after the grace period.
    finalizeAborted(taskId, reason)
  }

  // --- confirmation -------------------------------------------------------------

  function refuseVoice(rec: TaskRecord, item: PendingConfirmationView, why: string): never {
    log.error('runtime.confirm.voice_denied', { taskId: rec.taskId, nodeId: item.node_id, tier: item.tier, why })
    const node = rec.graph?.nodes.find((candidate) => candidate.id === item.node_id)
    const rung = node?.capability.rungs[0]
    if (node && rung) {
      // The attempt is part of the audit trail: what was asked, by which channel, and that it was refused.
      ledger.append({
        timestamp: now().toISOString(),
        node: ledgerNode(rec.taskId, node.id),
        tool: node.capability.id,
        args: node.args,
        result: { denied: why },
        rung,
        tier: item.tier as Tier,
        approver: 'voice',
      })
    }
    throw denied(why === 'tier3' ? 'voice cannot approve a tier 3 action' : 'the read-back does not match what was asked')
  }

  function confirm(params: TaskConfirmParams): TaskAck {
    const rec = mustGet(params.task_id)
    if (rec.state !== 'needs_confirmation') throw wrongState()
    const byId = new Map(rec.pending.map((item) => [item.node_id, item]))
    const chosen: PendingConfirmationView[] = []
    for (const id of params.node_ids) {
      const item = byId.get(id)
      if (!item) throw new RpcFailure('E_UNSUPPORTED', 'a node is not awaiting confirmation')
      chosen.push(item)
    }
    if (params.method === 'voice') {
      for (const item of chosen) {
        if (item.tier >= 3 || !item.voice_can_approve) refuseVoice(rec, item, 'tier3')
      }
    }
    const echoed = new Set(params.taint_ids ?? [])
    for (const item of chosen) {
      if (item.taint_sources.some((source) => !echoed.has(source.id))) {
        throw denied('the approval must echo every taint id from the confirmation')
      }
    }
    if (params.method === 'voice') {
      const expected = joinReadbacks(chosen.map((item) => ({ nodeId: item.node_id, readback: item.readback })))
      const first = chosen[0]
      if (params.readback !== expected && first) refuseVoice(rec, first, 'readback')
    }

    const approvals = new Map(rec.approvals.map((item) => [item.nodeId, item]))
    for (const item of chosen) {
      const taintIds = [...new Set([...(approvals.get(item.node_id)?.taintIds ?? []), ...item.taint_sources.map((source) => source.id)])]
      approvals.set(item.node_id, { nodeId: item.node_id, method: params.method, ...(taintIds.length > 0 ? { taintIds } : {}) })
    }
    const approved = new Set(params.node_ids)
    const remaining = rec.pending.filter((item) => !approved.has(item.node_id))
    if (remaining.length > 0) {
      // The executor reports every open confirmation at once, so run only when all are covered.
      patch(rec.taskId, { approvals: [...approvals.values()], pending: remaining })
      return ack(rec.taskId)
    }
    patch(rec.taskId, { approvals: [...approvals.values()], pending: [], state: 'running' })
    begin(rec.taskId, (live) => execute(rec.taskId, live))
    return ack(rec.taskId)
  }

  // --- public surface -----------------------------------------------------------

  return {
    submit(params, submitOptions) {
      const taskId = createId('task')
      const created = tasks.create({ taskId, source: params.source, text: params.text, now: now().toISOString() })
      if (submitOptions?.recipeId) patch(taskId, { recipe: { id: submitOptions.recipeId, name: null, version: null } })
      emit('task.created', { source: created.source, text_excerpt: excerpt(params.text) }, taskId)
      registerUntrusted(taskId, params.untrusted)
      begin(taskId, (live) => planTask(taskId, live))
      return { task_id: taskId }
    },

    answer(params) {
      const rec = mustGet(params.task_id)
      if (rec.state !== 'needs_input' || rec.question === null) throw wrongState()
      patch(rec.taskId, {
        state: 'planning',
        question: null,
        clarifications: [...rec.clarifications, { question: rec.question, answer: params.text }],
      })
      begin(rec.taskId, (live) => planTask(rec.taskId, live))
      return ack(rec.taskId)
    },

    steer(params) {
      const rec = mustGet(params.task_id)
      // A question is answered with task.answer; a finished task takes a new request.
      if (isTerminal(rec.state) || rec.state === 'needs_input') throw wrongState()
      if (rec.clarifications.filter((item) => item.question === STEERED).length >= MAX_STEERS) {
        throw new RpcFailure('E_UNSUPPORTED', 'this task already has the most notes it can take; cancel it and ask again')
      }
      patch(rec.taskId, { clarifications: [...rec.clarifications, { question: STEERED, answer: params.text }] })
      steered.add(rec.taskId)
      log.info('runtime.steer', { taskId: rec.taskId })
      return ack(rec.taskId)
    },

    confirm,

    async reject(params) {
      const rec = mustGet(params.task_id)
      if (rec.state !== 'needs_confirmation') throw wrongState()
      await abortTask(rec.taskId, 'rejected')
      return ack(rec.taskId)
    },

    resumeHuman(params) {
      const rec = mustGet(params.task_id)
      if (rec.state !== 'waiting_human') throw wrongState()
      if (!checkpoints.loadWaits(rec.taskId).some((wait) => wait.nodeId === params.node_id)) throw wrongState()
      patch(rec.taskId, { state: 'running', resumed: [...new Set([...rec.resumed, params.node_id])] })
      begin(rec.taskId, (live) => execute(rec.taskId, live))
      return ack(rec.taskId)
    },

    async cancel(params) {
      mustGet(params.task_id)
      await abortTask(params.task_id, 'cancelled')
      return ack(params.task_id)
    },

    async saveRecipe(params) {
      const rec = mustGet(params.task_id)
      // Like an approval, saving is the user's act: a click or a key press, never a voice command.
      if (params.method === 'voice') throw denied('voice cannot save a recipe')
      if (!recipes) throw new RpcFailure('E_UNSUPPORTED', 'recipes are not enabled')
      if (rec.state !== 'succeeded' || !rec.graph) throw wrongState()
      // ADR-0013: later steps took their arguments from earlier results, so a replay would repeat stale ones.
      if (roundsOf(rec.graph) > 0) throw new RpcFailure('E_UNSUPPORTED', 'a task that planned steps from its own results cannot be saved as a recipe yet')
      try {
        const saved = await recipes.record({
          name: params.name,
          request: rec.text,
          graph: rec.graph,
          run: {
            status: 'succeeded',
            replanCount: rec.replans,
            outcomes: checkpoints.load(rec.taskId).nodes.map((node) => ({ nodeId: node.nodeId, status: node.status })),
          },
          taint: checkpoints.loadTaint(rec.taskId),
        })
        return { task_id: rec.taskId, recipe: { id: saved.id, name: saved.name, version: saved.version } }
      } catch (error) {
        if (error instanceof RecipeError) throw new RpcFailure(error.code, error.message)
        throw error
      }
    },

    status(params) {
      const rec = mustGet(params.task_id)
      const saved = rec.graph ? checkpoints.load(rec.taskId).nodes : []
      const byNode = new Map(saved.map((node) => [node.nodeId, node]))
      const context = policyFor(rec)
      const views = rec.graph ? viewsOf(rec.graph, passFor(rec.graph, context), context) : new Map<string, NodeView>()
      return {
        ...summaryOf(rec),
        question: rec.question,
        reason: rec.reason,
        confirmations: rec.pending,
        waiting: rec.state === 'waiting_human' ? checkpoints.loadWaits(rec.taskId).map((wait) => ({ node_id: wait.nodeId, reason: wait.reason, detail: excerpt(wait.detail, CAPS.detail) })) : [],
        nodes: (rec.graph?.nodes ?? []).slice(0, CAPS.nodes).map((node) => {
          const row = byNode.get(node.id)
          return {
            node_id: node.id,
            capability_id: node.capability.id,
            status: row?.status ?? 'not_run',
            tier: row?.tier ?? views.get(node.id)?.tier ?? node.capability.tier,
            undo_handle: row?.undoHandle === null || row?.undoHandle === undefined ? null : cap(row.undoHandle, 500),
          }
        }),
      }
    },

    list(params) {
      return { tasks: tasks.list(params.limit).map(summaryOf) }
    },

    recover() {
      for (const rec of tasks.unfinished()) {
        if (lives.get(rec.taskId)?.work) continue
        if (rec.state === 'planning') begin(rec.taskId, (live) => planTask(rec.taskId, live))
        else if (rec.state === 'running' && rec.graph) begin(rec.taskId, (live) => execute(rec.taskId, live))
        else if (rec.state === 'running') begin(rec.taskId, (live) => planTask(rec.taskId, live))
      }
    },

    async killSwitch() {
      const open = tasks.unfinished()
      await Promise.all(open.map((rec) => abortTask(rec.taskId, 'kill_switch')))
      return open.length
    },

    async idle() {
      for (;;) {
        const running = [...lives.values()].flatMap((live) => (live.work ? [live.work] : []))
        if (running.length === 0) return
        await Promise.all(running)
      }
    },

    async stop() {
      stopping = true
      for (const live of lives.values()) live.abort.abort()
      await Promise.race([Promise.all([...lives.values()].flatMap((live) => (live.work ? [live.work] : []))), sleep(cancelGraceMs)])
    },
  }
}

function summaryOf(rec: TaskRecord): TaskSummary {
  return {
    task_id: rec.taskId,
    state: rec.state,
    source: rec.source,
    text_excerpt: excerpt(rec.text),
    created_at: rec.createdAt,
    updated_at: rec.updatedAt,
  }
}
