import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadGoldenTasks } from './load.js'
import { loadToolSource, lookupCapability, missingCapabilities } from './test-support/tool-source.js'

const phaseTasks = path.join(import.meta.dirname, '../fixtures/phase-1/tasks')

describe('T-132 golden tasks match tool code', () => {
  const tasks = loadGoldenTasks(phaseTasks)
  const sources = loadToolSource()

  it('reads tool source and every phase-1 task', () => {
    expect(sources.size).toBeGreaterThan(0)
    expect(tasks).toHaveLength(53)
  })

  it('every phase-1 capability id appears as a literal in tool source', () => {
    const missing = tasks.flatMap((task) => missingCapabilities(task, sources).map((id) => `${task.id} ${id}`))
    expect(missing).toEqual([])
  })

  it('every declared tier equals the tier in the tool definition', () => {
    const wrong: string[] = []
    for (const task of tasks) {
      for (const node of task.graph.nodes) {
        const { tiers } = lookupCapability(sources, node.capability.id)
        if (tiers.length === 0) wrong.push(`${task.id} ${node.capability.id} has no tier in code`)
        else if (tiers.some((tier) => tier !== node.capability.tier)) {
          wrong.push(`${task.id} ${node.capability.id} golden=${node.capability.tier} code=${tiers.join('/')}`)
        }
      }
    }
    expect(wrong).toEqual([])
  })

  it('an invented umbrella id is reported missing', () => {
    expect(lookupCapability(sources, 'dev.port.lifecycle').found).toBe(false)
    expect(lookupCapability(sources, 'dev.port.kill')).toEqual({ found: true, tiers: [3] })
  })
})
