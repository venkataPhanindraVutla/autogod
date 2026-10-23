/**
 * Durable DAG runner. The policy pass finishes before the first tool call.
 * A node is checkpointed only after it succeeds, so a killed daemon retries
 * the in-flight node with the same idempotency key and does not repeat a
 * committed one.
 */
import {
  RUNGS,
  ToolResultSchema,
  type ErrorCode,
  type EscalationTrigger,
  type Grant,
  type GrantMethod,
  type Rung,
  type Tier,
  type ToolResult,
} from '@omnis/capability-spec'
import { createLogger, type Logger } from '@omnis/shared'
import { evaluateGraph, isOutbound, PolicyContextSchema, type PolicyContext } from '../policy/index.js'
import { createTaintTracker, type TaintTracker, type UntrustedSource } from '../taint/index.js'
import { ExecutorError } from './errors.js'
import { buildGrant, idempotencyKeyFor, reservedKeysIn } from './grant.js'
import { ApprovalSchema, parseGraph, type Check, type TaskGraph, type TaskNode } from './graph.js'
import type { CheckpointStore, NeedsHuman } from './store.js'

const NEXT_TIER: Record<Tier, Tier> = { 0: 1, 1: 2, 2: 3, 3: 3 }

export const REPLAN_REASONS = [
  'postcondition',
  'precondition',
  'timeout',
  'unsupported',
  'denied',
  'partial',
  'not_applied',
  'invoke_failed',
] as const
export type ReplanReason = (typeof REPLAN_REASONS)[number]

export interface ToolCall {
  nodeId: string
  capabilityId: string
  rung: Rung
  /** What goes to the tool: the plan's arguments, plus (until T-025) the legacy fields the harness writes from the grant. */
  args: Record<string, unknown>
  dryRun: boolean
  /** Per call (ADR-0011): sha256 of task, node, arguments and granted tier. Null when the capability declares no replay. */
  idempotencyKey: string | null
  /** ADR-0011. Written by the executor only. */
  grant: Grant
  signal: AbortSignal
}

export interface ToolInvoker {
  invoke(call: ToolCall): Promise<ToolResult>
}

/** A tier and triggers a node is held to beyond the policy pass: a probe or a tool's refusal. Never lowers anything. */
export interface TierFloor {
  tier: Tier
  triggers: readonly EscalationTrigger[]
}

export interface ReplanRequest {
  taskId: string
  failedNodeId: string
  reason: ReplanReason
  errorCode: ErrorCode | null
  completedNodeIds: readonly string[]
  remainingNodeIds: readonly string[]
}

export type ReplanHook = (request: ReplanRequest) => Promise<unknown>

/** Names an untrusted origin on a confirmation. `web` is shown as `web_page`. */
export interface ConfirmationSource {
  id: string
  source: 'email' | 'chat' | 'web_page' | 'document' | 'tool_output'
  label: string
}

export interface PendingConfirmation {
  nodeId: string
  tier: Tier
  targets: readonly string[]
  voiceCanApprove: boolean
  /**
   * Present when a tool refused with E_DENIED and a higher `required_tier` (ADR-0011). The old approval
   * does not cover the raise: the caller must drop it and ask again at this tier.
   */
  raised?: TierFloor
  /** Present only when the hold is a taint hold. The approval must echo these ids as `taintIds`. */
  sources?: readonly ConfirmationSource[]
}

export interface NodeOutcome {
  nodeId: string
  status: 'succeeded' | 'failed' | 'not_run' | 'waiting_human'
  rung: Rung | null
  tier: Tier
  undoHandle: string | null
  errorCode: ErrorCode | null
}

/** Sent over IPC when a node pauses for the user (2FA, CAPTCHA, hardware key, login). */
export interface HumanWaitEvent {
  taskId: string
  nodeId: string
  reason: NeedsHuman['reason']
  detail: string
}

/** The user's answer to a pause. One per wait; drop it from the next call once the node has moved on. */
export interface HumanSignal {
  nodeId: string
  action: 'resume' | 'cancel'
}

export interface RunResult {
  taskId: string
  status: 'succeeded' | 'failed' | 'aborted' | 'needs_confirmation' | 'waiting_human'
  /** Present when status is `waiting_human`. */
  waiting?: Array<{ nodeId: string; reason: NeedsHuman['reason']; detail: string }>
  outcomes: NodeOutcome[]
  confirmations: PendingConfirmation[]
  notifications: Array<{ nodeId: string; tier: Tier }>
  replanCount: number
}

export interface RunGraphInput {
  taskId: string
  graph: unknown
  store: CheckpointStore
  invoke: ToolInvoker
  policy?: unknown
  approvals?: readonly unknown[]
  replan?: ReplanHook
  signal?: AbortSignal
  /** The user's resume or cancel for nodes paused in `waiting_human`. */
  humanSignals?: readonly HumanSignal[]
  /** Called each time a run returns with a node waiting for the user. */
  onNeedsHuman?: (event: HumanWaitEvent) => void
  /** Delay before a same-rung retry. Default 0; the caller supplies the backoff. */
  backoffMs?: number
  /** Tier probe results and run-time raises, by node id (ADR-0011). Applied as a floor under the policy tier. */
  floors?: ReadonlyMap<string, TierFloor>
  /** One replacement graph. A failure of that graph does not call the hook again. */
  maxReplans?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  log?: Logger
}

interface NodePlan {
  node: TaskNode
  tier: Tier
  triggers: readonly EscalationTrigger[]
  confirmation: 'auto' | 'notify' | 'confirm'
  targets: readonly string[]
}

type ApprovalMethod = 'click' | 'key' | 'voice'

type NodeFinish =
  | { kind: 'succeeded' }
  | { kind: 'aborted' }
  | { kind: 'needs_confirmation'; tier: Tier; sources?: readonly ConfirmationSource[]; raised?: TierFloor }
  | { kind: 'waiting_human'; needsHuman: NeedsHuman; rung: Rung; tier: Tier }
  | { kind: 'replan'; reason: ReplanReason; errorCode: ErrorCode | null; rung: Rung | null; tier: Tier }

function tierForRung(tier: Tier, rung: Rung): Tier {
  // ARCHITECTURE §3: a T5 attempt raises the tier by one. There is no tier above 3.
  if (rung !== 'T5') return tier
  return NEXT_TIER[tier]
}

/**
 * `resend` (T-025) always asks, whatever the tier and mode: a send that may already have gone out is released only by
 * the user, never by a notify-mode default.
 */
function confirmationFor(tier: Tier, tier2Mode: 'notify' | 'ask', triggers: readonly EscalationTrigger[] = []): NodePlan['confirmation'] {
  if (tier >= 3 || triggers.includes('resend')) return 'confirm'
  if (tier === 2) return tier2Mode === 'ask' ? 'confirm' : 'notify'
  return 'auto'
}

/** Tier 2 accepts click, key, or voice. Tier 3 accepts only click or key. */
function approvalCovers(tier: Tier, method: ApprovalMethod | undefined): boolean {
  if (tier >= 3) return method === 'click' || method === 'key'
  return method === 'click' || method === 'key' || method === 'voice'
}

function rememberNotification(
  notifications: RunResult['notifications'],
  nodeId: string,
  tier: Tier,
): void {
  if (notifications.some((item) => item.nodeId === nodeId && item.tier === tier)) return
  notifications.push({ nodeId, tier })
}

function raised(policyTier: Tier, riskTier: Tier | undefined): Tier {
  if (riskTier === undefined || riskTier <= policyTier) return policyTier
  return riskTier
}

function higherRung(rungs: readonly Rung[], current: Rung): Rung | undefined {
  const index = rungs.indexOf(current)
  if (index < 0) return undefined
  return rungs[index + 1]
}

/**
 * Retryable failures get one backoff retry on the same rung, then the next
 * rung. Absence (E_UNSUPPORTED) skips the retry and climbs. Denied and
 * partial are not recoverable.
 */
function decideRetry(
  kind: 'retryable' | 'unsupported' | 'fatal',
  rung: Rung,
  rungs: readonly Rung[],
  retriesUsed: number,
): { action: 'retry' } | { action: 'escalate'; rung: Rung } | { action: 'replan' } {
  if (kind === 'fatal') return { action: 'replan' }
  if (kind === 'unsupported') {
    const next = higherRung(rungs, rung)
    return next ? { action: 'escalate', rung: next } : { action: 'replan' }
  }
  if (retriesUsed < 1) return { action: 'retry' }
  const next = higherRung(rungs, rung)
  return next ? { action: 'escalate', rung: next } : { action: 'replan' }
}

function fieldValue(state: unknown, field: string): unknown {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) return undefined
  const record = state as Record<string, unknown>
  return Object.hasOwn(record, field) ? record[field] : undefined
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false
  return JSON.stringify(left) === JSON.stringify(right)
}

type CheckOutcome = 'pass' | 'fail' | 'unverifiable'

// A field the tool did not return cannot be evaluated: that is not a failed action.
function evaluate(check: Check, state: unknown): CheckOutcome {
  const value = fieldValue(state, check.field)
  if (value === undefined) return 'unverifiable'
  return sameValue(value, check.equals) ? 'pass' : 'fail'
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ExecutorError('aborted'))
      return
    }
    if (ms <= 0) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(new ExecutorError('aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

class Mutex {
  private tail: Promise<void> = Promise.resolve()

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail
    let release: () => void = () => {}
    this.tail = new Promise<void>((resolve) => {
      release = resolve
    })
    await previous
    try {
      return await fn()
    } finally {
      release()
    }
  }
}

function approvalTaintOf(input: readonly unknown[] | undefined): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const raw of input ?? []) {
    const parsed = ApprovalSchema.safeParse(raw)
    if (!parsed.success) throw new ExecutorError('approval does not match the executor schema')
    map.set(parsed.data.nodeId, new Set(parsed.data.taintIds ?? []))
  }
  return map
}

function sourceName(source: UntrustedSource): ConfirmationSource['source'] {
  return source === 'web' ? 'web_page' : source
}

function trackerSource(source: string): UntrustedSource {
  return source === 'web_page' ? 'web' : (source as UntrustedSource)
}

function collectStrings(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.add(value)
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out)
  } else if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) collectStrings(inner, out)
  }
}

/** Legacy marker: `untrusted: true` anywhere in result data. A sibling `source` string picks the origin. */
function legacyUntrusted(value: unknown): UntrustedSource | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = legacyUntrusted(item)
      if (found) return found
    }
    return null
  }
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.untrusted === true) {
    const named = typeof record.source === 'string' ? trackerSource(record.source) : 'tool_output'
    return ['web', 'email', 'document', 'tool_output', 'chat'].includes(named) ? named : 'tool_output'
  }
  for (const inner of Object.values(record)) {
    const found = legacyUntrusted(inner)
    if (found) return found
  }
  return null
}

/** Untrusted if the capability declares it, the result says so, or legacy data does. */
function untrustedSourceOf(node: TaskNode, result: ToolResult): UntrustedSource | null {
  const declared = result.untrusted?.source ?? node.capability.untrusted_output?.source
  if (declared) return trackerSource(declared)
  return legacyUntrusted(result.before) ?? legacyUntrusted(result.after)
}

/** Tags an untrusted result and checkpoints its fingerprint, before the node is checkpointed. */
function registerResult(node: TaskNode, result: ToolResult, args: OnceArgs): void {
  const source = untrustedSourceOf(node, result)
  if (!source) return
  const leaves = new Set<string>()
  collectStrings(result.before, leaves)
  collectStrings(result.after, leaves)
  if (leaves.size === 0) return
  const tagged = args.taint.tag({
    source,
    label: `${node.capability.id} result of ${node.id}`,
    text: [...leaves].join('\n'),
  })
  const stored = args.taint.snapshot().find((item) => item.id === tagged.id)
  if (stored) args.store.putTaint(args.taskId, stored)
}

/**
 * Sources of untrusted text in a tier >= 2 node's arguments, or null. An outbound node in a task that has
 * read untrusted content is held on every source the task holds, whatever its tier or wording (ADR-0012).
 */
function taintSourcesOf(node: TaskNode, tier: Tier, args: OnceArgs): ConfirmationSource[] | null {
  if (isOutbound(node.capability.id, node.args)) {
    const read = args.taint.sources()
    if (read.length > 0) return read.map((item) => ({ id: item.id, source: sourceName(item.source), label: item.label }))
  }
  if (tier < 2) return null
  const decision = args.taint.assess({
    node: { id: node.id, capability: node.capability, args: node.args },
    context: args.context,
  })
  if (!decision.tainted) return null
  return decision.sources.map((item) => ({ id: item.id, source: sourceName(item.source), label: item.label }))
}

/**
 * The taint gate. Runs before every tool call, including a dry-run read, so
 * nothing executes on a tainted tier >= 2 argument until the approval names
 * every source. Matching covers copies, slices and concatenation (taint/).
 */
function taintHold(
  node: TaskNode,
  tier: Tier,
  method: ApprovalMethod | undefined,
  approvedIds: Set<string> | undefined,
  args: OnceArgs,
): ConfirmationSource[] | null {
  const sources = taintSourcesOf(node, tier, args)
  if (!sources) return null
  const named = sources.every((item) => approvedIds?.has(item.id) === true)
  if (named && approvalCovers(tier, method)) return null
  return sources
}

function approvalsOf(input: readonly unknown[] | undefined): Map<string, ApprovalMethod> {
  const map = new Map<string, ApprovalMethod>()
  for (const raw of input ?? []) {
    const parsed = ApprovalSchema.safeParse(raw)
    if (!parsed.success) throw new ExecutorError('approval does not match the executor schema')
    map.set(parsed.data.nodeId, parsed.data.method)
  }
  return map
}

function kindOf(code: ErrorCode): 'retryable' | 'unsupported' | 'fatal' {
  if (code === 'E_TIMEOUT') return 'retryable'
  if (code === 'E_UNSUPPORTED') return 'unsupported'
  return 'fatal'
}

function reasonOf(code: ErrorCode): ReplanReason {
  if (code === 'E_TIMEOUT') return 'timeout'
  if (code === 'E_UNSUPPORTED') return 'unsupported'
  if (code === 'E_DENIED') return 'denied'
  return 'partial'
}

export async function runGraph(input: RunGraphInput): Promise<RunResult> {
  if (input.taskId.length === 0) throw new ExecutorError('task id is empty')
  const signal = input.signal ?? new AbortController().signal
  const sleep = input.sleep ?? defaultSleep
  const log = input.log ?? createLogger()
  const backoffMs = input.backoffMs ?? 0
  const maxReplans = input.maxReplans ?? 1
  const gui = new Mutex()
  // Fragment matching on: a slice or concatenation of untrusted text stays tainted.
  const taint = createTaintTracker({ fragments: true })
  taint.restore(input.store.loadTaint(input.taskId))
  let graphInput: unknown = input.graph
  let replanCount = 0

  const finish = (result: RunResult): RunResult => ({ ...result, replanCount })

  for (;;) {
    const graph = parseGraph(graphInput)
    const step = await runOnce({
      taskId: input.taskId,
      graph,
      store: input.store,
      invoke: input.invoke,
      policy: input.policy,
      approvals: input.approvals,
      signal,
      humanSignals: input.humanSignals ?? [],
      onNeedsHuman: input.onNeedsHuman,
      backoffMs,
      sleep,
      log,
      gui,
      taint,
      context: PolicyContextSchema.parse(input.policy ?? {}),
      floors: input.floors ?? new Map(),
    })
    if (step.kind === 'done') return finish(step.result)
    if (replanCount >= maxReplans || !input.replan) {
      input.store.putNode(input.taskId, {
        nodeId: step.failedNodeId,
        status: 'failed',
        rung: step.rung,
        tier: step.tier,
        undoHandle: null,
        errorCode: step.errorCode,
      })
      input.store.setStatus(input.taskId, 'failed')
      return finish(failedResult(input.taskId, graph, input.store, step.notifications))
    }
    replanCount += 1
    const next = await input.replan(step.request)
    if (next === null) {
      input.store.putNode(input.taskId, {
        nodeId: step.failedNodeId,
        status: 'failed',
        rung: step.rung,
        tier: step.tier,
        undoHandle: null,
        errorCode: step.errorCode,
      })
      input.store.setStatus(input.taskId, 'failed')
      return finish(failedResult(input.taskId, graph, input.store, step.notifications))
    }
    graphInput = next
  }
}

function failedResult(
  taskId: string,
  graph: TaskGraph,
  store: CheckpointStore,
  notifications: RunResult['notifications'],
): RunResult {
  return {
    taskId,
    status: 'failed',
    outcomes: outcomesOf(taskId, graph, store, new Map()),
    confirmations: [],
    notifications,
    replanCount: 0,
  }
}

interface OnceArgs {
  taskId: string
  graph: TaskGraph
  store: CheckpointStore
  invoke: ToolInvoker
  policy: unknown
  approvals: readonly unknown[] | undefined
  signal: AbortSignal
  humanSignals: readonly HumanSignal[]
  onNeedsHuman: ((event: HumanWaitEvent) => void) | undefined
  backoffMs: number
  sleep: (ms: number, signal: AbortSignal) => Promise<void>
  log: Logger
  gui: Mutex
  taint: TaintTracker
  context: PolicyContext
  floors: ReadonlyMap<string, TierFloor>
}

type OnceStep =
  | { kind: 'done'; result: RunResult }
  | {
      kind: 'replan'
      request: ReplanRequest
      failedNodeId: string
      reason: ReplanReason
      errorCode: ErrorCode | null
      rung: Rung | null
      tier: Tier
      notifications: RunResult['notifications']
    }

async function runOnce(args: OnceArgs): Promise<OnceStep> {
  const saved = args.store.load(args.taskId)
  if (saved.status === 'succeeded' || saved.status === 'failed') {
    return { kind: 'done', result: replay(args.taskId, args.graph, args.store, saved.status) }
  }

  const context = PolicyContextSchema.parse(args.policy ?? {})
  // Whole graph, before any invoke. An invalid node throws here.
  const pass = evaluateGraph(
    args.graph.nodes.map((node) => ({ id: node.id, capability: node.capability, args: node.args })),
    context,
  )
  const decisionById = new Map(pass.decisions.map((decision) => [decision.nodeId, decision]))
  const plans = new Map<string, NodePlan>()
  for (const node of args.graph.nodes) {
    const decision = decisionById.get(node.id)
    if (!decision) throw new ExecutorError('policy pass dropped a node')
    const floor = args.floors.get(node.id)
    const hinted = raised(decision.tier, node.risk_tier)
    const tier: Tier = floor && floor.tier > hinted ? floor.tier : hinted
    const triggers = [...new Set([...decision.escalations, ...(floor?.triggers ?? [])])]
    plans.set(node.id, {
      node,
      tier,
      triggers,
      confirmation: confirmationFor(tier, context.tier2Mode, triggers),
      targets: decision.targets,
    })
  }

  // Defence in depth (ADR-0011): the planner rejects reserved keys, and so does this, before anything is held or run.
  const succeededIds = new Set(saved.nodes.filter((item) => item.status === 'succeeded').map((item) => item.nodeId))
  for (const node of args.graph.nodes) {
    if (succeededIds.has(node.id)) continue
    if (reservedKeysIn(node.args).length === 0) continue
    args.log.error('executor.node.reserved_args', { nodeId: node.id })
    return {
      kind: 'replan',
      failedNodeId: node.id,
      reason: 'denied',
      errorCode: 'E_DENIED',
      rung: null,
      tier: plans.get(node.id)?.tier ?? node.capability.tier,
      notifications: [],
      request: {
        taskId: args.taskId,
        failedNodeId: node.id,
        reason: 'denied',
        errorCode: 'E_DENIED',
        completedNodeIds: [...succeededIds],
        remainingNodeIds: args.graph.nodes.filter((item) => !succeededIds.has(item.id)).map((item) => item.id),
      },
    }
  }

  // A node paused for the user stays paused until the user answers. No tool runs meanwhile.
  const waits = args.store.loadWaits(args.taskId)
  if (waits.length > 0) {
    if (args.signal.aborted) {
      args.store.setStatus(args.taskId, 'aborted')
      return { kind: 'done', result: abortedResult(args.taskId, args.graph, args.store, plans, []) }
    }
    const cancelled = waits.filter((wait) =>
      args.humanSignals.some((item) => item.nodeId === wait.nodeId && item.action === 'cancel'),
    )
    if (cancelled.length > 0) {
      for (const wait of cancelled) {
        args.store.putNode(args.taskId, {
          nodeId: wait.nodeId,
          status: 'failed',
          rung: null,
          tier: plans.get(wait.nodeId)?.tier ?? 0,
          undoHandle: null,
          errorCode: null,
        })
        args.store.clearWait(args.taskId, wait.nodeId)
      }
      args.store.setStatus(args.taskId, 'aborted')
      return { kind: 'done', result: abortedResult(args.taskId, args.graph, args.store, plans, []) }
    }
    const unresolved = waits.filter(
      (wait) => !args.humanSignals.some((item) => item.nodeId === wait.nodeId && item.action === 'resume'),
    )
    if (unresolved.length > 0) return { kind: 'done', result: waitingResult(args, plans, unresolved) }
    for (const wait of waits) args.store.clearWait(args.taskId, wait.nodeId)
  }

  const approvals = approvalsOf(args.approvals)
  const approvalTaint = approvalTaintOf(args.approvals)
  const done = new Set(saved.nodes.filter((node) => node.status === 'succeeded').map((node) => node.nodeId))
  const confirmations: PendingConfirmation[] = []
  for (const plan of plans.values()) {
    if (done.has(plan.node.id)) continue
    if (plan.confirmation !== 'confirm') continue
    const method = approvals.get(plan.node.id)
    if (plan.tier >= 3 && method === 'voice') {
      throw new ExecutorError('tier 3 approval requires a click or a key press')
    }
    if (method === undefined) {
      // One prompt: a tainted argument is named on the same confirmation, so the approval can echo
      // the sources and release both checks. Taint seen only later still holds in runNode.
      const sources = taintSourcesOf(plan.node, plan.tier, args)
      confirmations.push({
        nodeId: plan.node.id,
        tier: plan.tier,
        targets: plan.targets,
        voiceCanApprove: plan.tier < 3,
        ...(sources ? { sources } : {}),
      })
    }
  }
  const notifications = [...plans.values()]
    .filter((plan) => plan.confirmation === 'notify' && !done.has(plan.node.id))
    .map((plan) => ({ nodeId: plan.node.id, tier: plan.tier }))

  if (confirmations.length > 0) {
    return {
      kind: 'done',
      result: {
        taskId: args.taskId,
        status: 'needs_confirmation',
        outcomes: outcomesOf(args.taskId, args.graph, args.store, plans),
        confirmations,
        notifications,
        replanCount: 0,
      },
    }
  }

  if (args.graph.nodes.every((node) => done.has(node.id))) {
    args.store.setStatus(args.taskId, 'succeeded')
    return { kind: 'done', result: replay(args.taskId, args.graph, args.store, 'succeeded') }
  }

  args.store.setStatus(args.taskId, 'running')
  const pending = new Set(args.graph.nodes.filter((node) => !done.has(node.id)).map((node) => node.id))

  while (pending.size > 0) {
    if (args.signal.aborted) {
      args.store.setStatus(args.taskId, 'aborted')
      return { kind: 'done', result: abortedResult(args.taskId, args.graph, args.store, plans, notifications) }
    }
    const ready = args.graph.nodes.filter(
      (node) => pending.has(node.id) && node.depends_on.every((dep) => done.has(dep)),
    )
    if (ready.length === 0) throw new ExecutorError('task graph is blocked')

    const finished = await Promise.all(
      ready.map((node) =>
        runNode(
          node,
          plans.get(node.id)?.tier ?? node.capability.tier,
          plans.get(node.id)?.triggers ?? [],
          approvals,
          approvalTaint,
          args,
          context.tier2Mode,
          notifications,
        ),
      ),
    )

    for (let index = 0; index < ready.length; index += 1) {
      const node = ready[index]
      const step = finished[index]
      if (!node || !step) throw new ExecutorError('task graph is blocked')
      if (step.kind === 'succeeded') {
        pending.delete(node.id)
        done.add(node.id)
      }
    }

    if (finished.some((step) => step.kind === 'aborted')) {
      args.store.setStatus(args.taskId, 'aborted')
      return { kind: 'done', result: abortedResult(args.taskId, args.graph, args.store, plans, notifications) }
    }
    const paused = finished.flatMap((step, index) =>
      step.kind === 'waiting_human' && ready[index] ? [{ node: ready[index], step }] : [],
    )
    if (paused.length > 0) {
      for (const { node, step } of paused) {
        args.store.putNode(args.taskId, {
          nodeId: node.id,
          status: 'waiting_human',
          rung: step.rung,
          tier: step.tier,
          undoHandle: null,
          errorCode: null,
        })
        args.store.putWait(args.taskId, { nodeId: node.id, ...step.needsHuman })
      }
      return {
        kind: 'done',
        result: waitingResult(
          args,
          plans,
          paused.map(({ node, step }) => ({ nodeId: node.id, ...step.needsHuman })),
          notifications,
        ),
      }
    }
    const confirmationIndex = finished.findIndex((step) => step.kind === 'needs_confirmation')
    if (confirmationIndex >= 0) {
      const confirmation = finished[confirmationIndex]
      const node = ready[confirmationIndex]
      if (!confirmation || confirmation.kind !== 'needs_confirmation' || !node) {
        throw new ExecutorError('task graph is blocked')
      }
      return {
        kind: 'done',
        result: {
          taskId: args.taskId,
          status: 'needs_confirmation',
          outcomes: outcomesOf(args.taskId, args.graph, args.store, plans),
          confirmations: [
            {
              nodeId: node.id,
              tier: confirmation.tier,
              targets: plans.get(node.id)?.targets ?? [],
              voiceCanApprove: confirmation.tier < 3,
              ...(confirmation.raised ? { raised: confirmation.raised } : {}),
              ...(confirmation.sources && confirmation.sources.length > 0
                ? { sources: confirmation.sources }
                : {}),
            },
          ],
          notifications,
          replanCount: 0,
        },
      }
    }
    const failure = finished.find((step) => step.kind === 'replan')
    if (failure && failure.kind === 'replan') {
      const node = ready[finished.indexOf(failure)]
      if (!node) throw new ExecutorError('task graph is blocked')
      const completedNodeIds = [...done]
      const remainingNodeIds = args.graph.nodes.map((item) => item.id).filter((id) => !done.has(id))
      return {
        kind: 'replan',
        failedNodeId: node.id,
        reason: failure.reason,
        errorCode: failure.errorCode,
        rung: failure.rung,
        tier: failure.tier,
        notifications,
        request: {
          taskId: args.taskId,
          failedNodeId: node.id,
          reason: failure.reason,
          errorCode: failure.errorCode,
          completedNodeIds,
          remainingNodeIds,
        },
      }
    }
  }

  args.store.setStatus(args.taskId, 'succeeded')
  return {
    kind: 'done',
    result: {
      taskId: args.taskId,
      status: 'succeeded',
      outcomes: outcomesOf(args.taskId, args.graph, args.store, plans),
      confirmations: [],
      notifications,
      replanCount: 0,
    },
  }
}

function waitingResult(
  args: OnceArgs,
  plans: Map<string, NodePlan>,
  waits: ReadonlyArray<{ nodeId: string; reason: NeedsHuman['reason']; detail: string }>,
  notifications: RunResult['notifications'] = [],
): RunResult {
  args.store.setStatus(args.taskId, 'waiting_human')
  for (const wait of waits) {
    args.log.info('executor.node.waiting_human', { nodeId: wait.nodeId, reason: wait.reason })
    args.onNeedsHuman?.({ taskId: args.taskId, ...wait })
  }
  return {
    taskId: args.taskId,
    status: 'waiting_human',
    waiting: waits.map((wait) => ({ ...wait })),
    outcomes: outcomesOf(args.taskId, args.graph, args.store, plans),
    confirmations: [],
    notifications,
    replanCount: 0,
  }
}

function replay(taskId: string, graph: TaskGraph, store: CheckpointStore, status: 'succeeded' | 'failed'): RunResult {
  return {
    taskId,
    status,
    outcomes: outcomesOf(taskId, graph, store, new Map()),
    confirmations: [],
    notifications: [],
    replanCount: 0,
  }
}

function abortedResult(
  taskId: string,
  graph: TaskGraph,
  store: CheckpointStore,
  plans: Map<string, NodePlan>,
  notifications: RunResult['notifications'],
): RunResult {
  return {
    taskId,
    status: 'aborted',
    outcomes: outcomesOf(taskId, graph, store, plans),
    confirmations: [],
    notifications,
    replanCount: 0,
  }
}

function outcomesOf(
  taskId: string,
  graph: TaskGraph,
  store: CheckpointStore,
  plans: Map<string, NodePlan>,
): NodeOutcome[] {
  const saved = new Map(store.load(taskId).nodes.map((node) => [node.nodeId, node]))
  return graph.nodes.map((node) => {
    const row = saved.get(node.id)
    if (!row) {
      return {
        nodeId: node.id,
        status: 'not_run',
        rung: null,
        tier: plans.get(node.id)?.tier ?? node.capability.tier,
        undoHandle: null,
        errorCode: null,
      }
    }
    return {
      nodeId: node.id,
      status: row.status,
      rung: row.rung,
      tier: row.tier,
      undoHandle: row.undoHandle,
      errorCode: row.errorCode,
    }
  })
}

/** The grant the tool is called with: the node's final decision, the daemon's roots, the ids. */
function grantFor(
  node: TaskNode,
  tier: Tier,
  triggers: readonly EscalationTrigger[],
  confirmation: NodePlan['confirmation'],
  approved: ApprovalMethod | undefined,
  args: OnceArgs,
): Grant {
  let method: GrantMethod = 'auto'
  if (tier >= 2) method = approved ?? (confirmation === 'notify' ? 'notify' : 'auto')
  return buildGrant({
    tier,
    triggers,
    method,
    roots: args.context.roots,
    orgDomains: args.context.orgDomains,
    taskId: args.taskId,
    nodeId: node.id,
  })
}

/** A tool's refusal that names a higher tier or new triggers. Null when it adds nothing, so a refusal cannot loop. */
function raiseFor(result: ToolResult, tier: Tier, triggers: readonly EscalationTrigger[]): TierFloor | null {
  const required = result.error?.required_tier
  const added = (result.error?.required_triggers ?? []).filter((item) => !triggers.includes(item))
  if ((required === undefined || required <= tier) && added.length === 0) return null
  return { tier: required !== undefined && required > tier ? required : tier, triggers: [...triggers, ...added] }
}

async function runNode(
  node: TaskNode,
  baseTier: Tier,
  baseTriggers: readonly EscalationTrigger[],
  approvals: Map<string, ApprovalMethod>,
  approvalTaint: Map<string, Set<string>>,
  args: OnceArgs,
  tier2Mode: 'notify' | 'ask',
  notifications: RunResult['notifications'],
): Promise<NodeFinish> {
  const rungs = node.capability.rungs
  const first = rungs[0]
  if (!first) throw new ExecutorError('capability has no rung')
  let rung: Rung = first
  let preconditionRetries = 0
  let actionRetries = 0
  let preconditionPassed = node.precondition === undefined
  // A tool's own refusal (E_DENIED with required_tier) raises the node for the rest of this run.
  let floorTier: Tier = baseTier
  let triggers: readonly EscalationTrigger[] = baseTriggers

  for (;;) {
    if (args.signal.aborted) return { kind: 'aborted' }
    // The T5 raise applies to this call only. Earlier rungs keep the node's tier.
    const tier = tierForRung(floorTier, rung)
    const confirmation = confirmationFor(tier, tier2Mode, triggers)
    const method = approvals.get(node.id)
    if (confirmation === 'confirm' && !approvalCovers(tier, method)) {
      const sources = taintSourcesOf(node, tier, args)
      return { kind: 'needs_confirmation', tier, ...(sources ? { sources } : {}) }
    }
    const grant = grantFor(node, tier, triggers, confirmation, method, args)
    const held = taintHold(node, tier, method, approvalTaint.get(node.id), args)
    if (held) return { kind: 'needs_confirmation', tier, sources: held }
    if (confirmation === 'notify') rememberNotification(notifications, node.id, tier)

    if (!preconditionPassed && node.precondition) {
      const observed = await callTool(node, rung, true, tier, grant, args)
      if (observed.kind !== 'result') return observed.finish
      if (!observed.result.ok) {
        const code = observed.result.error?.code
        if (!code) return replanFinish('invoke_failed', null, rung, tier)
        const decision = decideRetry(kindOf(code), rung, rungs, preconditionRetries)
        const applied = await applyDecision(decision, reasonOf(code), code, rung, tier, node, args, () => {
          preconditionRetries += 1
        })
        if (applied.kind === 'continue') {
          rung = applied.rung
          if (applied.reset) {
            preconditionRetries = 0
            actionRetries = 0
            preconditionPassed = node.precondition === undefined
          }
          continue
        }
        return applied.finish
      }
      const precondition = evaluate(node.precondition, observed.result.before)
      // As with postconditions: a field the tool does not report cannot gate the step. Policy and confirmation still do.
      if (precondition === 'unverifiable') {
        args.log.info('executor.node.precondition_unverified', { nodeId: node.id, field: node.precondition.field })
      }
      if (precondition === 'fail') {
        const decision = decideRetry('retryable', rung, rungs, preconditionRetries)
        const applied = await applyDecision(decision, 'precondition', null, rung, tier, node, args, () => {
          preconditionRetries += 1
        })
        if (applied.kind === 'continue') {
          rung = applied.rung
          if (applied.reset) {
            preconditionRetries = 0
            actionRetries = 0
            preconditionPassed = false
          }
          continue
        }
        return applied.finish
      }
      preconditionPassed = true
    }

    const acted = await callTool(node, rung, false, tier, grant, args)
    if (acted.kind !== 'result') return acted.finish
    const result = acted.result
    if (!result.ok) {
      const code = result.error?.code
      const raise = code === 'E_DENIED' ? raiseFor(result, tier, triggers) : null
      if (raise) {
        // Same path as the T5 raise: the tier goes up, and a tier that asks is asked again. The old approval
        // covered the old tier, so nothing here approves the raise.
        floorTier = raise.tier
        triggers = raise.triggers
        const raisedTier = tierForRung(floorTier, rung)
        const raisedConfirmation = confirmationFor(raisedTier, tier2Mode, raise.triggers)
        args.log.info('executor.node.raised', { nodeId: node.id, from: tier, to: raisedTier })
        if (raisedConfirmation === 'confirm') {
          const sources = taintSourcesOf(node, raisedTier, args)
          return { kind: 'needs_confirmation', tier: raisedTier, raised: raise, ...(sources ? { sources } : {}) }
        }
        if (raisedConfirmation === 'notify') rememberNotification(notifications, node.id, raisedTier)
        continue
      }
      if (!code) return replanFinish('invoke_failed', null, rung, tier)
      const decision = decideRetry(kindOf(code), rung, rungs, actionRetries)
      const applied = await applyDecision(decision, reasonOf(code), code, rung, tier, node, args, () => {
        actionRetries += 1
      })
      if (applied.kind === 'continue') {
        rung = applied.rung
        if (applied.reset) {
          preconditionRetries = 0
          actionRetries = 0
          preconditionPassed = node.precondition === undefined
        }
        continue
      }
      return applied.finish
    }
    if (result.dry_run) {
      const decision = decideRetry('retryable', rung, rungs, actionRetries)
      const applied = await applyDecision(decision, 'not_applied', null, rung, tier, node, args, () => {
        actionRetries += 1
      })
      if (applied.kind === 'continue') {
        rung = applied.rung
        if (applied.reset) {
          preconditionRetries = 0
          actionRetries = 0
          preconditionPassed = node.precondition === undefined
        }
        continue
      }
      return applied.finish
    }
    const postcondition = node.postcondition ? evaluate(node.postcondition, result.after) : 'pass'
    if (node.postcondition && postcondition === 'unverifiable') {
      // Field name only: never the values.
      args.log.info('executor.node.postcondition_unverified', { nodeId: node.id, field: node.postcondition.field })
    }
    if (postcondition === 'fail') {
      const decision = decideRetry('retryable', rung, rungs, actionRetries)
      const applied = await applyDecision(decision, 'postcondition', null, rung, tier, node, args, () => {
        actionRetries += 1
      })
      if (applied.kind === 'continue') {
        rung = applied.rung
        if (applied.reset) {
          preconditionRetries = 0
          actionRetries = 0
          preconditionPassed = node.precondition === undefined
        }
        continue
      }
      return applied.finish
    }

    args.store.putNode(args.taskId, {
      nodeId: node.id,
      status: 'succeeded',
      rung,
      tier,
      undoHandle: result.undo_handle,
      errorCode: null,
    })
    args.log.info('executor.node.succeeded', { nodeId: node.id, rung, tier })
    return { kind: 'succeeded' }
  }
}

type Applied =
  | { kind: 'continue'; rung: Rung; reset: boolean }
  | { kind: 'stop'; finish: NodeFinish }

async function applyDecision(
  decision: ReturnType<typeof decideRetry>,
  reason: ReplanReason,
  errorCode: ErrorCode | null,
  rung: Rung,
  tier: Tier,
  node: TaskNode,
  args: OnceArgs,
  countRetry: () => void,
): Promise<Applied> {
  if (decision.action === 'retry') {
    countRetry()
    args.log.info('executor.node.retry', { nodeId: node.id, rung, tier })
    try {
      await args.sleep(args.backoffMs, args.signal)
    } catch {
      if (args.signal.aborted) return { kind: 'stop', finish: { kind: 'aborted' } }
      throw new ExecutorError('backoff failed')
    }
    return { kind: 'continue', rung, reset: false }
  }
  if (decision.action === 'escalate') {
    args.log.info('executor.node.escalate', { nodeId: node.id, rung: decision.rung, tier })
    return { kind: 'continue', rung: decision.rung, reset: true }
  }
  args.log.error('executor.node.failed', { nodeId: node.id, rung, tier, reason, code: errorCode })
  return { kind: 'stop', finish: replanFinish(reason, errorCode, rung, tier) }
}

function replanFinish(reason: ReplanReason, errorCode: ErrorCode | null, rung: Rung, tier: Tier): NodeFinish {
  return { kind: 'replan', reason, errorCode, rung, tier }
}

type ToolHit =
  | { kind: 'result'; result: ToolResult }
  | { kind: 'stopped'; finish: NodeFinish }

async function callTool(
  node: TaskNode,
  rung: Rung,
  dryRun: boolean,
  tier: Tier,
  grant: Grant,
  args: OnceArgs,
): Promise<ToolHit> {
  if (!RUNGS.includes(rung)) throw new ExecutorError('rung is not in the contract')
  // Checked again before every call: nothing the planner put in a reserved key reaches a tool.
  if (reservedKeysIn(node.args).length > 0) {
    args.log.error('executor.node.reserved_args', { nodeId: node.id })
    return { kind: 'stopped', finish: replanFinish('denied', 'E_DENIED', rung, tier) }
  }
  const invoke = (): Promise<ToolResult> =>
    args.invoke.invoke({
      nodeId: node.id,
      capabilityId: node.capability.id,
      rung,
      // T-025: the plan's arguments as they are; everything the tool needs from the harness is in the grant.
      args: node.args,
      dryRun,
      // The metadata key only declares replay support. The call key is per task, node, arguments and tier.
      idempotencyKey:
        node.capability.idempotency_key !== undefined
          ? idempotencyKeyFor({ taskId: args.taskId, nodeId: node.id, args: node.args, tier: grant.tier })
          : null,
      grant,
      signal: args.signal,
    })
  try {
    const raw = rung === 'T4' || rung === 'T5' ? await args.gui.run(invoke) : await invoke()
    if (args.signal.aborted) return { kind: 'stopped', finish: { kind: 'aborted' } }
    const parsed = ToolResultSchema.safeParse(raw)
    if (!parsed.success) return { kind: 'stopped', finish: replanFinish('invoke_failed', null, rung, tier) }
    registerResult(node, parsed.data, args)
    // Checked before ok: a wall stops the node whatever else the result says.
    if (parsed.data.needs_human) {
      return { kind: 'stopped', finish: { kind: 'waiting_human', needsHuman: parsed.data.needs_human, rung, tier } }
    }
    return { kind: 'result', result: parsed.data }
  } catch {
    if (args.signal.aborted) return { kind: 'stopped', finish: { kind: 'aborted' } }
    return { kind: 'stopped', finish: replanFinish('invoke_failed', null, rung, tier) }
  }
}
