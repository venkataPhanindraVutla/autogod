import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolvePlan, substitute } from './plans.js'
import { alignGoldenTask } from './test-support/alignment.js'
import { allGoldenTasks, allPlans, TOOLS, traceabilityGrades, windowsGradeANodes, windowsVars, WINDOWS_ADAPTERS } from './test-support/phase4-platforms.js'
import { loadToolSource } from './test-support/tool-source.js'

// T-406: platform tags, platform plans, and the Windows side of the gate (alignment, never a live run).
describe('T-406 platform tags', () => {
  const tasks = allGoldenTasks()
  const traced = traceabilityGrades()

  it('every golden task is measured on darwin, linux and win32, with a grade for each', () => {
    expect(tasks).toHaveLength(64)
    for (const task of tasks) {
      expect(task.platforms, task.id).toEqual(['darwin', 'linux', 'win32'])
      expect(Object.keys(task.grade_by_platform).sort(), task.id).toEqual(['darwin', 'linux', 'win32'])
    }
  })

  it('the macOS grade is the traceability grade wherever the table has one', () => {
    const wrong: string[] = []
    let compared = 0
    for (const task of tasks) {
      const want = traced.get(task.id)
      if (!want) continue
      compared += 1
      if (task.grade_by_platform.darwin !== want) wrong.push(`${task.id} golden=${task.grade_by_platform.darwin} traceability=${want}`)
    }
    expect(wrong).toEqual([])
    expect(compared).toBeGreaterThanOrEqual(50)
  })

  it('a grade-D task is never planned to succeed', () => {
    const plans = allPlans()
    for (const task of tasks) {
      for (const platform of ['linux', 'win32'] as const) {
        if (task.grade_by_platform[platform] !== 'D') continue
        const file = plans.get(task.id)
        const plan = file ? resolvePlan(file, task, platform) : undefined
        if (plan) expect([...plan.nodes.values()].some((node) => node.expect === 'ok'), `${task.id} ${platform}`).toBe(false)
      }
    }
  })
})

describe('T-406 platform plans', () => {
  const tasks = allGoldenTasks()
  const plans = allPlans()
  const byId = new Map(tasks.map((task) => [task.id, task]))

  it('every plan names a golden task and covers exactly its graph nodes', () => {
    for (const [id, file] of plans) {
      const task = byId.get(id)
      expect(task, id).toBeDefined()
      expect(Object.keys(file.nodes).sort(), id).toEqual(task!.graph.nodes.map((node) => node.id).sort())
    }
  })

  it('every grade-A Linux task has a Linux plan, and every grade-A Windows task a Windows plan marked pending a live run', () => {
    for (const task of tasks) {
      if (task.grade_by_platform.linux === 'A') expect(plans.get(task.id)?.linux, `${task.id} linux`).toBeDefined()
      if (task.grade_by_platform.win32 === 'A') {
        const section = plans.get(task.id)?.win32
        expect(section, `${task.id} win32`).toBeDefined()
        expect(section?.status, `${task.id} win32`).toBe('pending_live_run')
      }
    }
  })

  it('a Windows plan is never marked as run', () => {
    for (const [id, file] of plans) {
      if (file.win32) expect(file.win32.status, id).toBe('pending_live_run')
    }
  })

  it('a grade-A task that is planned to fail says why, and a node with a gap expects a failure', () => {
    for (const task of tasks) {
      const file = plans.get(task.id)
      const plan = file ? resolvePlan(file, task, 'linux') : undefined
      if (!plan) continue
      const failing = [...plan.nodes.values()].filter((node) => node.expect !== 'ok' && node.expect !== 'not_run')
      if (task.grade_by_platform.linux === 'A' && failing.length > 0) expect(failing.some((node) => node.gap), `${task.id} names its gap`).toBe(true)
      for (const node of plan.nodes.values()) if (node.gap) expect(node.expect, task.id).not.toBe('ok')
    }
  })

  it('every placeholder in every plan resolves', () => {
    for (const task of tasks) {
      const file = plans.get(task.id)
      if (!file) continue
      for (const platform of ['linux', 'win32'] as const) {
        const plan = resolvePlan(file, task, platform)
        if (!plan) continue
        const vars = { ...windowsVars(task.id), cred: 'x' }
        for (const node of plan.nodes.values()) expect(() => substitute(node.args, vars), `${task.id} ${platform}`).not.toThrow()
      }
    }
  })
})

describe('T-406 Windows grade-A golden tasks align with the tool code', () => {
  const tasks = allGoldenTasks().filter((task) => task.grade_by_platform.win32 === 'A')
  const sources = loadToolSource()

  it('there are grade-A Windows tasks, and none has a pending capability id', () => {
    expect(tasks.length).toBeGreaterThanOrEqual(35)
    for (const task of tasks) expect(task.pending_capabilities, task.id).toEqual([])
  })

  it('every capability id and tier is in the tool code', () => {
    for (const task of tasks) {
      expect(alignGoldenTask(task, sources), task.id).toMatchObject({ aligned: true, pending: [], missing: [], wrongTier: [], stalePending: [] })
    }
  })

  it('every capability on a grade-A Windows node has a decision about its Windows adapter, and the named tests exist and drive win32', () => {
    const capabilities = new Set(windowsGradeANodes().map((node) => node.capability))
    expect(capabilities.size).toBeGreaterThan(30)
    const undecided = [...capabilities].filter((id) => !(id in WINDOWS_ADAPTERS))
    expect(undecided).toEqual([])
    for (const [id, evidence] of Object.entries(WINDOWS_ADAPTERS)) {
      expect(evidence.note.length, id).toBeGreaterThan(10)
      for (const test of evidence.tests) {
        const file = path.join(TOOLS, test)
        expect(existsSync(file), `${id} ${test}`).toBe(true)
        expect(/win32|Windows/.test(readFileSync(file, 'utf8')), `${id} ${test} drives the Windows branch`).toBe(true)
      }
    }
  })
})
