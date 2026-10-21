import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadGoldenTasks } from './load.js'
import { parseGoldenTask, type GoldenTask, type TaskNode } from './schema.js'
import { alignGoldenTask, pendingReport } from './test-support/alignment.js'
import { loadToolSource } from './test-support/tool-source.js'

const phaseTasks = path.join(import.meta.dirname, '../fixtures/phase-2/tasks')

/** Capabilities that send or publish outside the machine. */
const OUTBOUND = new Set(['comms.message.send', 'dev.git.push', 'dev.git.pr_create'])

function ancestors(task: GoldenTask, node: TaskNode): TaskNode[] {
  const byId = new Map(task.graph.nodes.map((item) => [item.id, item]))
  const out: TaskNode[] = []
  const seen = new Set<string>()
  const walk = (current: TaskNode): void => {
    for (const dep of current.depends_on) {
      if (seen.has(dep)) continue
      seen.add(dep)
      const next = byId.get(dep)
      if (next) {
        out.push(next)
        walk(next)
      }
    }
  }
  walk(node)
  return out
}

describe('T-232 phase-2 golden tasks', () => {
  const tasks = loadGoldenTasks(phaseTasks)
  const sources = loadToolSource()

  it('loads UC-CMP-002 and UC-CMP-004 with phrasing variants and multi-node graphs', () => {
    expect(tasks.map((task) => task.id)).toEqual(['uc-cmp-002', 'uc-cmp-004'])
    for (const task of tasks) {
      expect(task.phrasings.length).toBeGreaterThanOrEqual(3)
      expect(task.graph.nodes.length).toBeGreaterThanOrEqual(8)
      expect(task.graph.nodes.some((node) => node.depends_on.length > 0)).toBe(true)
      for (const node of task.graph.nodes) {
        expect(node.postcondition).toBeDefined()
        expect(node.risk_tier).toBe(node.capability.tier)
      }
    }
  })

  it('CMP-002 fans out the downloads in parallel and joins them', () => {
    const task = tasks.find((item) => item.id === 'uc-cmp-002')!
    const parallel = task.graph.nodes.filter((node) => node.depends_on.length === 1 && node.depends_on[0] === 'find')
    expect(parallel.length).toBeGreaterThanOrEqual(2)
    expect(task.graph.nodes.find((node) => node.id === 'parse')?.depends_on).toEqual(['fetch-a', 'fetch-b'])
  })

  it('every outbound node follows a preview or draft node and requires review_approved', () => {
    for (const task of tasks) {
      const outbound = task.graph.nodes.filter(
        (node) => OUTBOUND.has(node.capability.id) && /^(send|push|pr-submit)$/.test(node.id),
      )
      expect(outbound.length).toBeGreaterThan(0)
      for (const node of outbound) {
        expect(node.precondition).toEqual({ field: 'review_approved', equals: true })
        const before = ancestors(task, node)
        expect(before.some((item) => /^(review|push-preview|pr-preview)$/.test(item.id))).toBe(true)
      }
    }
  })

  it('send, push and pr-submit are tier 2 or higher, and a recipient escalation is declared', () => {
    for (const task of tasks) {
      for (const node of task.graph.nodes.filter((item) => /^(send|push|pr-submit)$/.test(item.id))) {
        expect(node.capability.tier).toBeGreaterThanOrEqual(2)
      }
    }
    const send = tasks[0]!.graph.nodes.find((node) => node.id === 'send')!
    expect(send.capability.tier_escalation).toContainEqual({ trigger: 'external_recipient', raise_to: 3 })
  })

  it('pending ids are expected-missing, never aligned, and reported', () => {
    const reports = tasks.map((task) => alignGoldenTask(task, sources))
    for (const report of reports) {
      expect(report.missing).toEqual([])
      expect(report.wrongTier).toEqual([])
      // Fails when a pending capability lands in tool code: drop it from the task then.
      expect(report.stalePending).toEqual([])
    }
    // CMP-002 still waits on T-211; CMP-004 has nothing pending since T-126.
    expect(reports.find((report) => report.taskId === 'uc-cmp-002')?.aligned).toBe(false)
    const listed = pendingReport(reports)
    // Only capabilities that are not in tool code yet: the T-211 draft.
    expect([...listed.entries()]).toEqual([['comms.message.draft', ['uc-cmp-002']]])
  })

  it('dev nodes that are not pending exist in tool code at the declared tier', () => {
    const task = tasks.find((item) => item.id === 'uc-cmp-004')!
    const report = alignGoldenTask(task, sources)
    expect(report.pending).toEqual([])
    expect(report.missing).toEqual([])
    expect(report.wrongTier).toEqual([])
    expect(report.stalePending).toEqual([])
    expect(report.aligned).toBe(true)
  })
})

describe('T-232 alignment check on synthetic tool source', () => {
  const task = (pending: string[]): GoldenTask =>
    parseGoldenTask({
      id: 'sample',
      phrasings: ['x'],
      pending_capabilities: pending,
      graph: {
        nodes: [
          { id: 'one', capability: { id: 'demo.thing.read', tier: 0, rungs: ['T0'], dry_run: false, tier_escalation: [] }, args: {}, depends_on: [] },
          { id: 'two', capability: { id: 'demo.thing.write', tier: 1, rungs: ['T0'], dry_run: true, idempotency_key: 'k', tier_escalation: [] }, args: {}, depends_on: ['one'] },
        ],
      },
    })
  const code = (body: string): Map<string, string> => new Map([['a.ts', body]])

  it('a pending id that is absent is reported pending and not aligned', () => {
    const report = alignGoldenTask(task(['demo.thing.write']), code("{ id: 'demo.thing.read', tier: 0 }"))
    expect(report).toMatchObject({ pending: ['demo.thing.write'], missing: [], aligned: false })
  })

  it('a pending id that exists in code is stale', () => {
    const report = alignGoldenTask(
      task(['demo.thing.write']),
      code("{ id: 'demo.thing.read', tier: 0 }\n{ id: 'demo.thing.write', tier: 1 }"),
    )
    expect(report.stalePending).toEqual(['demo.thing.write'])
    expect(report.aligned).toBe(false)
  })

  it('an absent id that is not pending is missing, and a tier mismatch is reported', () => {
    expect(alignGoldenTask(task([]), code("{ id: 'demo.thing.read', tier: 0 }")).missing).toEqual(['demo.thing.write'])
    const wrong = alignGoldenTask(task([]), code("{ id: 'demo.thing.read', tier: 0 }\n{ id: 'demo.thing.write', tier: 2 }"))
    expect(wrong.wrongTier).toEqual(['demo.thing.write golden=1 code=2'])
  })

  it('all ids found at the right tier and nothing pending is aligned', () => {
    const report = alignGoldenTask(task([]), code("{ id: 'demo.thing.read', tier: 0 }\n{ id: 'demo.thing.write', tier: 1 }"))
    expect(report.aligned).toBe(true)
  })

  it('a pending id that is not a node capability is rejected', () => {
    expect(() => task(['nope.id'])).toThrow()
  })
})
