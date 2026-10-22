import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadGoldenTasks } from './load.js'
import { scoreGoldenTask } from './score.js'
import { alignGoldenTask } from './test-support/alignment.js'
import { loadToolSource } from './test-support/tool-source.js'

// T-300 golden tasks for UC-MED-001 ... 007, in the phase-1 format (task, observed run, policy decision).
const tasksDir = path.join(import.meta.dirname, '../fixtures/phase-3/tasks')
const runsDir = path.join(import.meta.dirname, '../fixtures/phase-3/runs')
const traceability = path.join(import.meta.dirname, '../../../../docs/traceability.md')
const UCS = ['UC-MED-001', 'UC-MED-002', 'UC-MED-003', 'UC-MED-004', 'UC-MED-005', 'UC-MED-006', 'UC-MED-007']

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8')) as unknown

describe('T-300 media golden tasks', () => {
  const tasks = loadGoldenTasks(tasksDir)
  const sources = loadToolSource()

  it('has one golden task per MED use case, with phrasing variants and no tier 3 or T5 node', () => {
    expect(tasks.map((task) => task.id)).toEqual(UCS.map((uc) => uc.toLowerCase()))
    for (const task of tasks) {
      expect(task.phrasings.length, task.id).toBeGreaterThanOrEqual(3)
      for (const node of task.graph.nodes) {
        expect(node.capability.rungs, task.id).not.toContain('T5')
        expect(node.capability.dry_run, task.id).toBe(true)
        expect(node.capability.idempotency_key, task.id).toBe(node.capability.id)
        expect(node.risk_tier, task.id).toBe(node.capability.tier)
        expect(node.postcondition, task.id).toBeDefined()
        expect(node.rollback, task.id).toBeTruthy()
      }
    }
  })

  it('every golden run scores as passed', () => {
    for (const task of tasks) {
      const score = scoreGoldenTask(task, readJson(path.join(runsDir, `${task.id}.json`)))
      expect(score.failures, task.id).toEqual([])
      expect(score.passed, task.id).toBe(true)
    }
  })

  it('every capability id exists in tool code at the declared tier (aligned, nothing pending)', () => {
    for (const task of tasks) {
      const report = alignGoldenTask(task, sources)
      expect(report, task.id).toMatchObject({ aligned: true, missing: [], wrongTier: [], pending: [] })
    }
  })

  it('traceability rows MED-001 to MED-007 carry real ids, the golden task and the rungs', () => {
    const rows = new Map<string, string[]>()
    for (const line of readFileSync(traceability, 'utf8').split('\n')) {
      if (line.startsWith('| UC-MED-')) {
        const cells = line.split('|').map((cell) => cell.trim())
        rows.set(cells[1] as string, cells)
      }
    }
    expect([...rows.keys()]).toEqual(UCS)
    for (const task of tasks) {
      const uc = task.id.toUpperCase()
      const cells = rows.get(uc) as string[]
      expect(cells[7], uc).toBe(task.id)
      expect(existsSync(path.join(tasksDir, `${cells[7]}.json`)), uc).toBe(true)
      expect(cells[8], uc).toMatch(/^Built/)
      const listed = (cells[3] as string).split(',').map((id) => id.trim())
      for (const node of task.graph.nodes) expect(listed, uc).toContain(node.capability.id)
      for (const id of listed) expect(task.graph.nodes.map((node) => node.capability.id), uc).toContain(id)
      for (const node of task.graph.nodes) {
        const rungs = (cells[4] as string).match(/T[0-5]/g) ?? []
        expect(node.capability.rungs, uc).toEqual(rungs)
      }
    }
  })

  it('a lowered tier on the recording node fails the score', () => {
    const task = tasks.find((item) => item.id === 'uc-med-007')!
    const run = structuredClone(readJson(path.join(runsDir, 'uc-med-007.json'))) as { policy: { tier: number }[] }
    run.policy[0]!.tier = 1
    const score = scoreGoldenTask(task, run)
    expect(score.passed).toBe(false)
    expect(score.failures.map((failure) => failure.explanation)).toContain('a tier cannot be lowered')
  })
})
