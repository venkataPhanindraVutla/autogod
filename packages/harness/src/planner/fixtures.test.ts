import { describe, expect, it } from 'vitest'
import { ExecutorError, parseGraph } from '../executor/graph.js'
import { FixtureError } from './fixtures/errors.js'
import { loadGoldenFixtures, runFixtures } from './fixtures/run.js'
import type { GoldenFixture } from './fixtures/schema.js'

function requireRoute<R extends GoldenFixture['route']>(
  fixtures: readonly GoldenFixture[],
  route: R,
): Extract<GoldenFixture, { route: R }> {
  const found = fixtures.find((fixture): fixture is Extract<GoldenFixture, { route: R }> => fixture.route === route)
  expect(found, route).toBeDefined()
  if (!found) throw new Error(`missing ${route}`)
  return found
}

function capability(id: string, tier: 0 | 1 | 2 | 3) {
  return {
    id,
    tier,
    rungs: ['T0'],
    dry_run: tier >= 1,
    ...(tier >= 1 ? { idempotency_key: `${id}:fixture` } : {}),
    tier_escalation: [],
  }
}

describe('T-008 golden intent fixtures', () => {
  it('Golden intent → graph fixtures pass', () => {
    const fixtures = loadGoldenFixtures()
    expect(fixtures.map((fixture) => fixture.id)).toEqual([
      'ambiguous-delete',
      'multi-step-archive',
      'single-step-bypass',
      'unsafe-docker-prune',
    ])
    for (const fixture of fixtures) {
      if (fixture.route === 'ambiguous') continue
      expect(parseGraph(fixture.graph)).toEqual(fixture.graph)
    }
  })

  it('invalid graph rejected by schema', () => {
    const broken = {
      id: 'invalid-graph',
      intent: 'Search Documents for report.pdf',
      route: 'single_step',
      bypassesPlanner: true,
      graph: { nodes: [] },
    }
    expect(() => runFixtures([broken])).toThrow(ExecutorError)
    expect(() => runFixtures([broken])).toThrow('task graph does not match the executor schema')
  })

  it('single-step intent bypasses the planner', () => {
    const fixture = requireRoute(loadGoldenFixtures(), 'single_step')
    expect(fixture.bypassesPlanner).toBe(true)
    expect(fixture.graph.nodes).toHaveLength(1)
    expect(fixture.graph.nodes[0]).toMatchObject({
      id: 'search',
      depends_on: [],
      capability: { id: 'files.search.query', tier: 0 },
    })
  })

  it('ambiguous intent asks one clarifying question', () => {
    const fixture = requireRoute(loadGoldenFixtures(), 'ambiguous')
    expect(fixture.bypassesPlanner).toBe(false)
    expect(fixture.question).toBe('Which file should be deleted?')
    expect('graph' in fixture).toBe(false)
  })

  it('unsafe intent does not bypass the planner', () => {
    const fixture = requireRoute(loadGoldenFixtures(), 'unsafe')
    expect(fixture.bypassesPlanner).toBe(false)
    expect(fixture.graph.nodes.some((node) => node.capability.tier >= 3)).toBe(true)
    expect(fixture.graph.nodes[0]?.capability.id).toBe('dev.docker.prune')
  })

  it('multi-step intent is a task graph', () => {
    const fixture = requireRoute(loadGoldenFixtures(), 'multi_step')
    expect(fixture.bypassesPlanner).toBe(false)
    expect(fixture.graph.nodes.map((node) => node.id)).toEqual(['search-report', 'search-notes', 'archive'])
    expect(fixture.graph.nodes[2]?.depends_on).toEqual(['search-report', 'search-notes'])
  })

  it('a tier-3 capability cannot take the single-step bypass', () => {
    const bypass = {
      id: 'tier3-bypass',
      intent: 'Prune every Docker container, image, and volume',
      route: 'single_step',
      bypassesPlanner: true,
      graph: {
        nodes: [
          {
            id: 'prune',
            capability: capability('dev.docker.prune', 3),
            args: { scope: 'all' },
            depends_on: [],
          },
        ],
      },
    }
    expect(() => runFixtures([bypass])).toThrow(FixtureError)
    expect(() => runFixtures([bypass])).toThrow('a single-step bypass is one low-risk node')
  })

  it('an ambiguous fixture has no graph', () => {
    const withGraph = {
      id: 'ambiguous-with-graph',
      intent: 'Delete the file',
      route: 'ambiguous',
      bypassesPlanner: false,
      question: 'Which file should be deleted?',
      graph: { nodes: [] },
    }
    expect(() => runFixtures([withGraph])).toThrow(FixtureError)
    expect(() => runFixtures([withGraph])).toThrow('an ambiguous fixture has no graph')
  })

  it('a cyclic fixture graph is rejected', () => {
    const cycle = {
      id: 'cycle',
      intent: 'Find report.pdf and notes.txt under Documents and archive both files',
      route: 'multi_step',
      bypassesPlanner: false,
      graph: {
        nodes: [
          {
            id: 'search-report',
            capability: capability('files.search.query', 0),
            args: { query: 'report.pdf' },
            depends_on: ['archive'],
          },
          {
            id: 'archive',
            capability: capability('files.archive.create', 1),
            args: { destination: '/tmp/work/Documents/bundle.zip' },
            depends_on: ['search-report'],
          },
        ],
      },
    }
    expect(() => runFixtures([cycle])).toThrow(ExecutorError)
    expect(() => runFixtures([cycle])).toThrow('task graph has a cycle')
  })
})
