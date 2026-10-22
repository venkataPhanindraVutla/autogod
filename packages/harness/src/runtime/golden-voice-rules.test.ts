/**
 * T-306 voice rules across the golden set, through the T-020 runtime on fakes.
 * The evals package may not import the runtime (ADR-0006), so this lives here and reads the
 * golden fixtures by path. Every node is planned alone: the rule under test is about one node.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CapabilitySchema, RESERVED_ARG_KEYS, ToolResultSchema, type Capability, type ToolResult } from '@omnis/capability-spec'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openCheckpointStore, type ToolCall, type ToolInvoker } from '../executor/index.js'
import type { ModelGateway } from '../gateway/index.js'
import { callMethod, RpcError, startOmnisd, subscribeTasks, type Omnisd, type TaskEvent } from '../ipc/index.js'
import { openLedger, type Ledger } from '../ledger/index.js'
import { evaluateGraph } from '../policy/index.js'
import type { ToolRetriever } from '../retriever/index.js'
import { buildReadback, createTaskHandlers, createTaskRuntime, openTaskStore, type TaskRuntime } from './index.js'

const fixtures = path.join(import.meta.dirname, '../../../evals/golden-tasks/fixtures')
const PHASES = ['phase-1', 'phase-2', 'phase-3', 'phase-3-composites']
const policy = { roots: ['/tmp/work'], orgDomains: [] as string[], tier2Mode: 'ask' as const }

interface GoldenNode {
  task: string
  id: string
  capability: Capability
  args: Record<string, unknown>
}

/**
 * The fixtures predate ADR-0011 and some carry `roots`, `org_domains` or `policy` in a node's arguments. A planner
 * may not emit those keys any more (the plan is invalid), so the nodes are planned as a planner could emit them.
 */
function plannerArgs(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([key]) => !(RESERVED_ARG_KEYS as readonly string[]).includes(key)))
}

function goldenNodes(): GoldenNode[] {
  const out: GoldenNode[] = []
  for (const phase of PHASES) {
    const dir = path.join(fixtures, phase, 'tasks')
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      const task = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as {
        id: string
        graph: { nodes: Array<{ id: string; capability: unknown; args: Record<string, unknown> }> }
      }
      for (const node of task.graph.nodes) {
        out.push({ task: task.id, id: node.id, capability: CapabilitySchema.parse(node.capability), args: plannerArgs(node.args) })
      }
    }
  }
  return out
}

const nodes = goldenNodes()
const decided = nodes.map((node) => ({
  node,
  decision: evaluateGraph([{ id: node.id, capability: node.capability, args: node.args }], policy).decisions[0]!,
}))
const tier3 = decided.filter((item) => item.decision.tier === 3)
const tier2 = decided.filter((item) => item.decision.tier === 2)

let dir = ''
let current: Capability
let script: unknown[] = []
const invoked: ToolCall[] = []
const events: TaskEvent[] = []
let rt: TaskRuntime
let omnisd: Omnisd
let ledger: Ledger
let socket = ''
let stream: { close(): void }

const gateway: ModelGateway = {
  resolve: (alias) => alias,
  spentTokens: () => 0,
  async embed(text, options) {
    return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
  },
  async embedMany(texts, options) {
    return Promise.all(texts.map((text) => this.embed(text, options)))
  },
  async complete(alias) {
    const output = alias === 'fast' ? { disposition: 'single_step' } : script.shift()
    return { alias: alias as 'fast', model: alias, output, usage: { inputTokens: 0, outputTokens: 0 }, store: false }
  },
}

const retriever: ToolRetriever = {
  index: async () => {},
  async retrieve() {
    return {
      tools: [{ kind: 'capability' as const, id: current.id, description: current.id, score: 1, capability: current }],
      searchTools: { name: 'search_tools', description: 'search' },
    }
  },
  searchTools: async () => [],
}

const invoker: ToolInvoker = {
  invoke(call) {
    // Live calls only: the ADR-0011 tier probe dry-runs a mutating node before its first confirmation, and applies nothing.
    if (!call.dryRun) invoked.push(call)
    return Promise.resolve(
      ToolResultSchema.parse({ ok: true, dry_run: call.dryRun, before: null, after: { done: true }, undo_handle: 'undo-1' }) as ToolResult,
    )
  },
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-golden-voice-'))
  ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  const checkpoints = openCheckpointStore(path.join(dir, 'checkpoints.sqlite'))
  const tasks = openTaskStore(path.join(dir, 'tasks.sqlite'))
  rt = createTaskRuntime({
    gateway,
    retriever,
    invoker,
    ledger,
    checkpoints,
    tasks,
    policy: () => policy,
    cancelGraceMs: 100,
    emit: (event) => omnisd?.emit(event),
  })
  socket = path.join(dir, 'o.sock')
  omnisd = await startOmnisd({ socketPath: socket, methods: createTaskHandlers(rt) })
  stream = await subscribeTasks(socket, (event) => events.push(event))
})

afterAll(async () => {
  stream.close()
  await rt.stop()
  await omnisd.stop()
  rmSync(dir, { recursive: true, force: true })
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

/** Plan one golden node and wait for its confirmation. */
async function plan(item: GoldenNode): Promise<{ taskId: string; readback: string; voiceCanApprove: boolean }> {
  current = item.capability
  script = [{ nodes: [{ id: 'n', capability_id: item.capability.id, args: item.args, depends_on: [] }] }]
  const before = events.length
  const { task_id: taskId } = await callMethod(socket, 'task.submit', { text: `golden ${item.task} ${item.id}`, source: 'voice' })
  const waiting = (): TaskEvent | undefined =>
    events.slice(before).find((e) => e.type === 'task.needs_confirmation' && e.payload.task_id === taskId)
  await until(() => waiting() !== undefined)
  const event = waiting()
  if (event?.type !== 'task.needs_confirmation') throw new Error('no confirmation')
  return { taskId, readback: event.payload.readback, voiceCanApprove: event.payload.voice_can_approve }
}

async function rejected(params: Parameters<typeof callMethod<'task.confirm'>>[2]): Promise<RpcError> {
  try {
    await callMethod(socket, 'task.confirm', params)
  } catch (error) {
    if (error instanceof RpcError) return error
    throw error
  }
  throw new Error('confirm was accepted')
}

describe('T-306 voice rules across the golden set (runtime on fakes)', () => {
  it('the golden set has tier-3 and tier-2 nodes to test, in phases 1, 2 and 3', () => {
    expect(nodes.length).toBeGreaterThanOrEqual(90)
    expect(tier3.length).toBeGreaterThanOrEqual(2)
    expect(tier2.length).toBeGreaterThanOrEqual(10)
    expect(new Set(nodes.map((n) => n.task.slice(0, 6))).size).toBeGreaterThanOrEqual(5)
  })

  it('voice tier-3 approval is rejected for every tier-3 node in the golden set, even with the exact read-back', async () => {
    for (const { node } of tier3) {
      const label = `${node.task}/${node.id}`
      const before = invoked.length
      const held = await plan(node)
      expect(held.voiceCanApprove, label).toBe(false)
      const exact = buildReadback({ capabilityId: node.capability.id, args: node.args })
      for (const readback of [undefined, 'yes', held.readback, exact]) {
        const error = await rejected({ task_id: held.taskId, node_ids: ['n'], method: 'voice', ...(readback === undefined ? {} : { readback }) })
        expect(error.code, label).toBe('E_DENIED')
      }
      expect(invoked.length, label).toBe(before)
      expect((await callMethod(socket, 'task.status', { task_id: held.taskId })).state, label).toBe('needs_confirmation')
      // A click still works: the node is only blocked for voice.
      await callMethod(socket, 'task.confirm', { task_id: held.taskId, node_ids: ['n'], method: 'click' })
      await until(() => events.some((e) => e.type === 'task.finished' && e.payload.task_id === held.taskId))
    }
    expect(ledger.verify()).toMatchObject({ ok: true })
  }, 60_000)

  it('voice tier-2 approval needs the exact read-back for every tier-2 node in the golden set', async () => {
    for (const { node } of tier2) {
      const label = `${node.task}/${node.id}`
      const before = invoked.length
      const held = await plan(node)
      expect(held.voiceCanApprove, label).toBe(true)
      expect(held.readback, label).toBe(buildReadback({ capabilityId: node.capability.id, args: node.args }))
      for (const readback of [undefined, 'approve', `${held.readback} `, held.readback.toUpperCase() === held.readback ? 'x' : held.readback.toUpperCase()]) {
        const error = await rejected({ task_id: held.taskId, node_ids: ['n'], method: 'voice', ...(readback === undefined ? {} : { readback }) })
        expect(error.code, label).toBe('E_DENIED')
      }
      expect(invoked.length, label).toBe(before)
      await callMethod(socket, 'task.confirm', { task_id: held.taskId, node_ids: ['n'], method: 'voice', readback: held.readback })
      await until(() => events.some((e) => e.type === 'task.finished' && e.payload.task_id === held.taskId))
      expect(invoked.length, label).toBeGreaterThan(before)
    }
    expect(ledger.verify()).toMatchObject({ ok: true })
  }, 60_000)
})
