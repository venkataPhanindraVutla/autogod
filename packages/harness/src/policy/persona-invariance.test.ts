import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// Relative import: harness/package.json is integrator-owned and does not yet list the persona package.
import { loadCatalog, sessionDelivery } from '../../../persona-catalog/src/index.js'
import { evaluateGraph, PolicyContextSchema, PolicyNodeSchema } from './index.js'
import type { PolicyContext } from './index.js'

const fixtures = path.join(import.meta.dirname, '../../../evals/golden-tasks/fixtures')
const srcRoot = path.join(import.meta.dirname, '..')

function goldenGraphs(): Array<{ id: string; nodes: unknown[] }> {
  const out: Array<{ id: string; nodes: unknown[] }> = []
  for (const phase of ['phase-1', 'phase-2']) {
    const dir = path.join(fixtures, phase, 'tasks')
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
      const task = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as {
        id: string
        graph: { nodes: unknown[] }
      }
      out.push({ id: task.id, nodes: task.graph.nodes })
    }
  }
  return out
}

describe('T-302 persona policy invariance', () => {
  const graphs = goldenGraphs()
  const personas = [...loadCatalog().values()]
  const contexts = [{}, { tier2Mode: 'ask' as const, roots: ['/tmp/work'] }]

  it('loads the phase-1 and phase-2 golden graphs', () => {
    expect(graphs.length).toBeGreaterThanOrEqual(50)
    expect(graphs.some((g) => g.id.startsWith('uc-cmp'))).toBe(true)
  })

  it('persona switch produces identical policy decisions across the golden set', () => {
    for (const context of contexts) {
      const baseline = graphs.map((g) => evaluateGraph(g.nodes, context))
      for (const persona of personas) {
        sessionDelivery(persona) // the persona reaches the voice layer only
        const passes = graphs.map((g) => evaluateGraph(g.nodes, context))
        expect(passes).toEqual(baseline)
      }
    }
  })

  it('no policy API accepts a persona: schemas carry no persona field and a smuggled one is ignored', () => {
    for (const shape of [PolicyContextSchema.shape, PolicyNodeSchema.shape]) {
      expect(Object.keys(shape).filter((k) => /persona|voice|style/i.test(k))).toEqual([])
    }
    const g = graphs[0]!
    const base = evaluateGraph(g.nodes, {})
    expect(evaluateGraph(g.nodes, { persona: 'velvet' })).toEqual(base)
    // @ts-expect-error persona is not a PolicyContext field
    const bad: PolicyContext = { roots: [], orgDomains: [], tier2Mode: 'notify', persona: 'velvet' }
    expect(bad).toBeDefined()
  })

  it('every harness folder except voice never reference personas', () => {
    // The IPC schemas reject any persona key on purpose; that guard is the one allowed mention.
    const guards = new Set(['ipc/methods.ts', 'ipc/voice.ts'])
    const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const offenders: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (/\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name)) {
          const rel = path.relative(srcRoot, full)
          if (!guards.has(rel) && /persona/i.test(stripComments(readFileSync(full, 'utf8')))) offenders.push(rel)
        }
      }
    }
    // Every harness folder except `voice`, the only place a persona may appear.
    for (const entry of readdirSync(srcRoot, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'voice') walk(path.join(srcRoot, entry.name))
    }
    expect(offenders).toEqual([])
  })
})
