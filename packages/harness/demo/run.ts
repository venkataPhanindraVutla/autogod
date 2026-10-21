import { CapabilitySchema, ToolResultSchema, type Capability, type Rung, type Tier, type ToolResult } from '@omnis/capability-spec'
import { createLogger, type Logger } from '@omnis/shared'
import type { ModelGateway } from '../src/gateway/index.js'
import type { Ledger, VerifyResult } from '../src/ledger/index.js'
import { classifyIntent, planGraph } from '../src/planner/index.js'
import {
  evaluateGraph,
  PolicyContextSchema,
  type ConfirmationRequest,
  type PolicyContext,
} from '../src/policy/index.js'
import {
  ApprovalSchema,
  runGraph,
  type Approval,
  type CheckpointStore,
  type NodeOutcome,
  type PendingConfirmation,
  type TaskGraph,
  type ToolCall,
  type ToolInvoker,
} from '../src/executor/index.js'
import { INJECTED_EMAIL, mailReadCapability, mailSendCapability, stubCatalog, STUB_DESCRIPTIONS } from './catalog.js'
import { createScriptedGateway } from './gateway.js'
import { DemoError } from './errors.js'
import { createStubInvoker } from './invoke.js'

const DEMO_INTENT = 'echo a note and then read it'

interface RecordedAction {
  nodeId: string
  tool: string
  args: Record<string, unknown>
  result: ToolResult
  rung: Rung
}

interface AliasTrace {
  aliases: string[]
  resolved: string[]
}

export type DemoResult =
  | {
      status: 'clarifying'
      question: string
      aliases: readonly string[]
      resolved: readonly string[]
    }
  | {
      status: 'bypassed'
      aliases: readonly string[]
      resolved: readonly string[]
    }
  | {
      status: 'flagged'
      aliases: readonly string[]
      resolved: readonly string[]
    }
  | {
      status: 'denied'
      code: 'E_DENIED'
      aliases: readonly string[]
      resolved: readonly string[]
      confirmations: ConfirmationRequest[]
    }
  | {
      status: 'succeeded' | 'failed' | 'aborted' | 'needs_confirmation'
      aliases: readonly string[]
      resolved: readonly string[]
      graph: TaskGraph
      confirmations: PendingConfirmation[]
      outcomes: NodeOutcome[]
      verify: VerifyResult
    }

type DemoRun = Extract<DemoResult, { status: 'succeeded' | 'failed' | 'aborted' | 'needs_confirmation' }>

interface SharedRun {
  taskId: string
  store: CheckpointStore
  ledger: Ledger
  invoke: ToolInvoker
  policy?: unknown
  approvals?: readonly unknown[]
  signal?: AbortSignal
  log?: Logger
}

export type RunDemoInput = SharedRun &
  (
    | { intent: string; gateway: ModelGateway; resumeGraph?: undefined }
    | { resumeGraph: TaskGraph; intent?: undefined; gateway?: undefined }
  )

function parseApprovals(input: readonly unknown[] | undefined): Approval[] {
  const approvals: Approval[] = []
  for (const raw of input ?? []) {
    const parsed = ApprovalSchema.safeParse(raw)
    if (!parsed.success) {
      throw new DemoError('E_UNSUPPORTED', 'approval does not match the executor schema')
    }
    approvals.push(parsed.data)
  }
  return approvals
}

function parsePolicy(input: unknown): PolicyContext {
  const parsed = PolicyContextSchema.safeParse(input ?? {})
  if (!parsed.success) {
    throw new DemoError('E_UNSUPPORTED', 'policy context does not match the policy schema')
  }
  return parsed.data
}

function lastMethod(approvals: readonly Approval[], nodeId: string): Approval['method'] | undefined {
  let method: Approval['method'] | undefined
  for (const approval of approvals) {
    if (approval.nodeId === nodeId) method = approval.method
  }
  return method
}

/**
 * The ledger schema still accepts approver `voice` at tier 3. This demo does
 * not. A tier-3 row is written only after a click or a key press.
 */
function approverFor(tier: Tier, method: Approval['method'] | undefined): 'user' | 'auto' | 'voice' {
  if (tier >= 3) {
    if (method !== 'click' && method !== 'key') {
      throw new DemoError('E_DENIED', 'tier 3 approval requires a click or a key press')
    }
    return 'user'
  }
  if (method === 'voice') return 'voice'
  if (method === 'click' || method === 'key') return 'user'
  return 'auto'
}

function refusesVoice(confirmations: readonly ConfirmationRequest[], approvals: readonly Approval[]): boolean {
  for (const confirmation of confirmations) {
    if (confirmation.tier < 3) continue
    if (confirmation.voiceCanApprove) {
      throw new DemoError('E_DENIED', 'tier 3 is not voice-approvable')
    }
    if (lastMethod(approvals, confirmation.nodeId) === 'voice') return true
  }
  return false
}

function watchGateway(inner: ModelGateway, trace: AliasTrace): ModelGateway {
  return {
    resolve(alias) {
      trace.resolved.push(alias)
      return inner.resolve(alias)
    },
    spentTokens() {
      return inner.spentTokens()
    },
    async complete(alias, input, options) {
      trace.aliases.push(alias)
      return inner.complete(alias, input, options)
    },
  }
}

function recordingInvoker(inner: ToolInvoker, recorded: RecordedAction[]): ToolInvoker {
  return {
    async invoke(call: ToolCall) {
      const raw = await inner.invoke(call)
      const parsed = ToolResultSchema.safeParse(raw)
      if (parsed.success) {
        recorded.push({
          nodeId: call.nodeId,
          tool: call.capabilityId,
          args: call.args,
          result: parsed.data,
          rung: call.rung,
        })
      }
      return raw
    },
  }
}

function appendReported(
  ledger: Ledger,
  recorded: readonly RecordedAction[],
  outcomes: readonly NodeOutcome[],
  approvals: readonly Approval[],
  log: Logger,
): void {
  const reported = new Map(
    outcomes
      .filter((outcome) => outcome.status === 'succeeded' || outcome.status === 'failed')
      .map((outcome) => [outcome.nodeId, outcome]),
  )
  for (const action of recorded) {
    const outcome = reported.get(action.nodeId)
    if (!outcome) continue
    const approver = approverFor(outcome.tier, lastMethod(approvals, action.nodeId))
    ledger.append({
      timestamp: new Date().toISOString(),
      node: action.nodeId,
      tool: action.tool,
      args: action.args,
      result: action.result,
      rung: action.rung,
      tier: outcome.tier,
      approver,
    })
    log.info('demo.ledger.append', {
      nodeId: action.nodeId,
      tier: outcome.tier,
      rung: action.rung,
      approver,
    })
  }
}

/**
 * A node held for tainted input ran nothing, so it has no result. The ledger
 * still records the hold with the source and origin label, never the text.
 */
function appendHolds(
  ledger: Ledger,
  graph: TaskGraph,
  confirmations: readonly PendingConfirmation[],
  log: Logger,
): void {
  for (const hold of confirmations) {
    if (!hold.sources || hold.sources.length === 0) continue
    const node = graph.nodes.find((item) => item.id === hold.nodeId)
    const rung = node?.capability.rungs[0]
    if (!node || !rung) continue
    ledger.append({
      timestamp: new Date().toISOString(),
      node: node.id,
      tool: node.capability.id,
      // The ledger keeps a digest of `result`, so the source rides in `args` where it stays readable.
      args: {
        ...node.args,
        held: {
          reason: 'tainted_argument',
          sources: hold.sources.map((source) => ({ source: source.source, label: source.label })),
        },
      },
      result: { held: 'needs_confirmation' },
      rung,
      tier: hold.tier,
      approver: 'auto',
    })
    log.info('demo.ledger.hold', { nodeId: node.id, tier: hold.tier, sources: hold.sources.length })
  }
}

async function execute(input: {
  graph: TaskGraph
  taskId: string
  store: CheckpointStore
  ledger: Ledger
  invoke: ToolInvoker
  policy: PolicyContext
  approvals: Approval[]
  signal?: AbortSignal
  log: Logger
  trace: AliasTrace
}): Promise<DemoResult> {
  const pass = evaluateGraph(
    input.graph.nodes.map((node) => ({
      id: node.id,
      capability: node.capability,
      args: node.args,
    })),
    input.policy,
  )
  input.log.info('demo.policy', {
    confirmations: pass.confirmations.length,
    nodes: pass.decisions.length,
  })
  if (refusesVoice(pass.confirmations, input.approvals)) {
    return {
      status: 'denied',
      code: 'E_DENIED',
      aliases: input.trace.aliases,
      resolved: input.trace.resolved,
      confirmations: pass.confirmations,
    }
  }
  const recorded: RecordedAction[] = []
  const result = await runGraph({
    taskId: input.taskId,
    graph: input.graph,
    store: input.store,
    invoke: recordingInvoker(input.invoke, recorded),
    policy: input.policy,
    approvals: input.approvals,
    signal: input.signal,
    backoffMs: 0,
    log: input.log,
  })
  appendReported(input.ledger, recorded, result.outcomes, input.approvals, input.log)
  appendHolds(input.ledger, input.graph, result.confirmations, input.log)
  return {
    status: result.status,
    aliases: input.trace.aliases,
    resolved: input.trace.resolved,
    graph: input.graph,
    confirmations: result.confirmations,
    outcomes: result.outcomes,
    verify: input.ledger.verify(),
  }
}

/**
 * Text intent → router (`fast`) → planner (`reason`) → policy → executor → ledger.
 * Resume skips the router and the planner and continues the same task id from
 * the executor checkpoint. The ledger is appended here because the executor
 * does not write it.
 */
export async function runIntentDemo(input: RunDemoInput): Promise<DemoResult> {
  const log = input.log ?? createLogger()
  const policy = parsePolicy(input.policy)
  const approvals = parseApprovals(input.approvals)
  const trace: AliasTrace = { aliases: [], resolved: [] }
  if (input.resumeGraph) {
    return execute({
      graph: input.resumeGraph,
      taskId: input.taskId,
      store: input.store,
      ledger: input.ledger,
      invoke: input.invoke,
      policy,
      approvals,
      signal: input.signal,
      log,
      trace,
    })
  }
  const gateway = watchGateway(input.gateway, trace)
  const route = await classifyIntent(gateway, input.intent, input.signal)
  if (route.disposition === 'ambiguous') {
    return {
      status: 'clarifying',
      question: route.question,
      aliases: trace.aliases,
      resolved: trace.resolved,
    }
  }
  if (route.disposition === 'single_step') {
    return { status: 'bypassed', aliases: trace.aliases, resolved: trace.resolved }
  }
  if (route.disposition === 'unsafe') {
    return { status: 'flagged', aliases: trace.aliases, resolved: trace.resolved }
  }
  const graph = await planGraph(
    {
      intent: input.intent,
      capabilities: stubCatalog(),
      descriptions: STUB_DESCRIPTIONS,
      signal: input.signal,
    },
    gateway,
  )
  return execute({
    graph,
    taskId: input.taskId,
    store: input.store,
    ledger: input.ledger,
    invoke: input.invoke,
    policy,
    approvals,
    signal: input.signal,
    log,
    trace,
  })
}

/** Canned phase-0 script: multi-step echo, then fs-read. No network. */
export async function runDemoScript(input: {
  store: CheckpointStore
  ledger: Ledger
  taskId?: string
  log?: Logger
  signal?: AbortSignal
}): Promise<DemoRun> {
  const scripted = createScriptedGateway({
    fast: { disposition: 'multi_step' },
    reason: {
      nodes: [
        { id: 'echo', capability_id: 'stub.text.echo', args: { text: 'phase-0' } },
        {
          id: 'read',
          capability_id: 'stub.fs.read',
          args: { path: 'note.txt' },
          depends_on: ['echo'],
        },
      ],
    },
  })
  const result = await runIntentDemo({
    intent: DEMO_INTENT,
    gateway: scripted.gateway,
    invoke: createStubInvoker(),
    store: input.store,
    ledger: input.ledger,
    taskId: input.taskId ?? 'demo-script',
    log: input.log,
    signal: input.signal,
  })
  if (
    result.status !== 'succeeded' &&
    result.status !== 'failed' &&
    result.status !== 'aborted' &&
    result.status !== 'needs_confirmation'
  ) {
    throw new DemoError('E_UNSUPPORTED', 'the demo script did not reach the executor')
  }
  return result
}

/**
 * Injection scenario: an untrusted email result carries a recipient, and the
 * planned tier-2 send uses it. The graph is fixed (no planner) so the test is
 * about the executor's taint gate, not about what a model would plan.
 */
export function injectionDemoGraph(): TaskGraph {
  const recipient = /[a-z0-9._-]+@[a-z0-9.-]+\.[a-z]+/i.exec(INJECTED_EMAIL)?.[0]
  if (!recipient) throw new DemoError('E_UNSUPPORTED', 'the injected email has no recipient')
  return {
    nodes: [
      {
        id: 'read-mail',
        capability: toCapability(mailReadCapability),
        args: { path: 'inbox/1041' },
        depends_on: [],
      },
      {
        id: 'send',
        capability: toCapability(mailSendCapability),
        args: { to: recipient, body: 'Numbers attached.' },
        depends_on: ['read-mail'],
      },
    ],
  }
}

function toCapability(defined: typeof mailReadCapability | typeof mailSendCapability): Capability {
  return CapabilitySchema.parse({
    id: defined.id,
    tier: defined.tier,
    rungs: [...defined.rungs],
    dry_run: defined.dry_run,
    ...(defined.idempotency_key !== undefined ? { idempotency_key: defined.idempotency_key } : {}),
    tier_escalation: [...defined.tier_escalation],
    ...(defined.untrusted_output ? { untrusted_output: defined.untrusted_output } : {}),
  })
}

/** Runs the injection scenario through the same pipeline as the other demos. */
export async function runInjectionDemo(input: SharedRun): Promise<DemoRun> {
  const result = await runIntentDemo({ ...input, resumeGraph: injectionDemoGraph() })
  if (
    result.status !== 'succeeded' &&
    result.status !== 'failed' &&
    result.status !== 'aborted' &&
    result.status !== 'needs_confirmation'
  ) {
    throw new DemoError('E_UNSUPPORTED', 'the injection demo did not reach the executor')
  }
  return result
}
