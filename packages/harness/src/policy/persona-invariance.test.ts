import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
// Relative import: harness/package.json is integrator-owned and does not yet list the persona package.
import { loadCatalog, renderUtterance, sessionDelivery } from '../../../persona-catalog/src/index.js'
import { createVoiceService } from '../voice/index.js'
import { evaluateGraph, PolicyContextSchema, PolicyNodeSchema } from './index.js'
import type { PolicyContext } from './index.js'

const fixtures = path.join(import.meta.dirname, '../../../evals/golden-tasks/fixtures')
const srcRoot = path.join(import.meta.dirname, '..')

function goldenGraphs(): Array<{ id: string; nodes: unknown[] }> {
  const out: Array<{ id: string; nodes: unknown[] }> = []
  // The whole golden set: phase 1, phase 2, the T-300 media tasks and the T-306 composites.
  for (const phase of ['phase-1', 'phase-2', 'phase-3', 'phase-3-composites']) {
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

  it('loads the phase-1, phase-2 and phase-3 golden graphs', () => {
    expect(graphs.length).toBeGreaterThanOrEqual(62)
    for (const id of ['uc-cmp-001', 'uc-cmp-002', 'uc-cmp-003', 'uc-cmp-004', 'uc-med-001', 'uc-med-007', 'uc-sys-001']) {
      expect(graphs.map((g) => g.id), id).toContain(id)
    }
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

  it('persona invariance across the golden set: tiers and voice eligibility do not move when the persona changes', () => {
    const context = { roots: ['/tmp/work'], tier2Mode: 'ask' as const }
    const key = (g: { nodes: unknown[] }) =>
      evaluateGraph(g.nodes, context).decisions.map((d) => [d.nodeId, d.tier, d.confirmation, d.voiceCanApprove])
    const baseline = graphs.map(key)
    for (const persona of personas) {
      sessionDelivery(persona)
      expect(graphs.map(key), persona.id).toEqual(baseline)
    }
    // Every tier-3 decision in the set is a confirm that voice cannot approve.
    const tier3 = graphs.flatMap((g) => evaluateGraph(g.nodes, context).decisions.filter((d) => d.tier === 3))
    expect(tier3.length).toBeGreaterThan(0)
    for (const decision of tier3) expect(decision).toMatchObject({ confirmation: 'confirm', voiceCanApprove: false })
  })

  it('clarity override: every tier-3 utterance in the golden set is neutral for every persona', () => {
    const context = { roots: ['/tmp/work'] }
    const tier3 = graphs.flatMap((g) => evaluateGraph(g.nodes, context).confirmations.filter((c) => c.tier === 3))
    expect(tier3.length).toBeGreaterThan(0)
    for (const persona of personas) {
      sessionDelivery(persona) // style is delivery only; the instructions pin the neutral register
      expect(sessionDelivery(persona).instructions, persona.id).toMatch(/confirmations, errors, recipients, file paths and amounts plainly and exactly, in a neutral register/)
      for (const confirmation of tier3) {
        const spoken = renderUtterance([
          { kind: 'plain', text: 'Okay, one moment.' },
          { kind: 'confirmation_tier3', text: `Confirm tier 3 action ${confirmation.nodeId}` },
          ...confirmation.targets.map((text) => ({ kind: 'path' as const, text })),
        ])
        expect(spoken.has_neutral, `${persona.id}/${confirmation.nodeId}`).toBe(true)
        for (const segment of spoken.segments) {
          expect(segment.register, `${persona.id}/${confirmation.nodeId}/${segment.kind}`).toBe(segment.kind === 'plain' ? 'persona' : 'neutral')
        }
        expect(spoken.segments.find((s) => s.kind === 'confirmation_tier3')?.register).toBe('neutral')
      }
    }
  })
})

describe('T-308 persona invariance on the local voice path', () => {
  const catalog = loadCatalog()
  const ids = [...catalog.keys()].filter((id) => id !== 'custom')

  function localService(outputs: unknown[]) {
    const gateway = {
      resolve: (a: string) => a,
      spentTokens: () => 0,
      async embed(text, options) {
        return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
      },
      async embedMany(texts, options) {
        return Promise.all(texts.map((text) => this.embed(text, options)))
      },
      realtimeConfig: () => ({ reasoningEffort: 'low' }),
      complete: async () => ({ alias: 'fast', model: 'fast', output: outputs.shift(), usage: { inputTokens: 0, outputTokens: 0 }, store: false }),
    }
    const runtime = {
      submit: vi.fn(() => ({ task_id: 't1' })),
      status: vi.fn(),
      cancel: vi.fn(),
      confirm: vi.fn(),
      list: vi.fn(() => ({ tasks: [] })),
    }
    const service = createVoiceService({ gateway: gateway as never, runtime: runtime as never, catalog })
    return { service, runtime }
  }

  it('voice.turn hands the runtime the same call whatever the persona; the persona only changes wording and delivery', async () => {
    const submitted: unknown[] = []
    const registers: string[][] = []
    for (const id of ids) {
      const { service, runtime } = localService([
        { action: 'tool_call', name: 'delegate', arguments: { task_text: 'delete old.txt' } },
        { action: 'reply', text: 'On it.' },
      ])
      const out = await service.handlers['voice.turn']!({ conversation_id: 'c', transcript: 'delete old.txt', persona_context: { persona_id: id } })
      expect(runtime.confirm, id).not.toHaveBeenCalled()
      submitted.push(runtime.submit.mock.calls)
      registers.push(out.segments.map((s) => s.register))
    }
    for (const calls of submitted) expect(calls).toEqual(submitted[0])
    expect(registers.every((r) => r.join() === registers[0]!.join())).toBe(true)
  })

  it('voice.local_config varies delivery only: speed, voices and strategy, never the glossary, engine or mode rules', async () => {
    const configs = []
    for (const id of ids) {
      const { service } = localService([])
      configs.push(await service.handlers['voice.local_config']!({ persona_context: { persona_id: id, hour: 12 }, settings: {} }))
    }
    expect(new Set(configs.map((c) => c.persona.id)).size).toBe(ids.length)
    expect(new Set(configs.map((c) => JSON.stringify([c.glossary, c.stt_engine, c.native_voice, c.mode]))).size).toBe(1)
    for (const c of configs) expect(Object.keys(c).filter((k) => /tier|policy|confirm|approve/i.test(k))).toEqual([])
  })

  it('the local path has no handle on policy: the persona never appears in the task API params', async () => {
    const { service, runtime } = localService([
      { action: 'tool_call', name: 'delegate', arguments: { task_text: 'hello', persona: 'velvet' } },
      { action: 'reply', text: 'ok' },
    ])
    await service.handlers['voice.turn']!({ conversation_id: 'c', transcript: 'hello', persona_context: { persona_id: 'velvet' } })
    // A smuggled persona argument is refused as bad arguments, so the runtime never sees it.
    expect(runtime.submit).not.toHaveBeenCalled()
  })
})

