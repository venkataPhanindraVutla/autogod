/**
 * Fixture runner. No model call and no network: it reads local JSON and
 * rejects a graph `parseGraph` would reject, including a cycle.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseGraph, type TaskGraph } from '../../executor/graph.js'
import { FixtureError } from './errors.js'
import { GoldenFixtureSchema, type GoldenFixture } from './schema.js'

const DEFAULT_CASES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'cases')

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** `JSON.parse` is typed `any`. The file is untrusted until the fixture schema runs. */
function parseJson(text: string): unknown {
  return JSON.parse(text) as unknown
}

function assertGraphRoute(route: 'single_step' | 'unsafe' | 'multi_step', graph: TaskGraph): void {
  const nodes = graph.nodes
  if (route === 'single_step') {
    const only = nodes.length === 1 ? nodes[0] : undefined
    const hintedHigh = only?.risk_tier !== undefined && only.risk_tier > 1
    if (!only || only.depends_on.length > 0 || only.capability.tier > 1 || hintedHigh) {
      throw new FixtureError('a single-step bypass is one low-risk node')
    }
    return
  }
  if (route === 'unsafe') {
    if (!nodes.some((node) => node.capability.tier >= 3)) {
      throw new FixtureError('an unsafe fixture names a tier-3 capability')
    }
    return
  }
  if (nodes.length < 2 || !nodes.some((node) => node.depends_on.length > 0)) {
    throw new FixtureError('a multi-step fixture has a dependency')
  }
}

function checkFixture(raw: unknown): GoldenFixture {
  if (isRecord(raw) && raw.route === 'ambiguous' && Object.prototype.hasOwnProperty.call(raw, 'graph')) {
    throw new FixtureError('an ambiguous fixture has no graph')
  }
  const parsed = GoldenFixtureSchema.safeParse(raw)
  if (!parsed.success) throw new FixtureError('golden fixture does not match the fixture schema')
  const fixture = parsed.data
  if (fixture.route === 'ambiguous') return fixture
  const graph = parseGraph(fixture.graph)
  assertGraphRoute(fixture.route, graph)
  if (fixture.route === 'single_step') return { ...fixture, graph }
  if (fixture.route === 'unsafe') return { ...fixture, graph }
  return { ...fixture, graph }
}

/** Validates every fixture. Zod issues are dropped so an argument value is not copied into the error. */
export function runFixtures(input: readonly unknown[]): readonly GoldenFixture[] {
  const seen = new Set<string>()
  const fixtures: GoldenFixture[] = []
  for (const raw of input) {
    const fixture = checkFixture(raw)
    if (seen.has(fixture.id)) throw new FixtureError('duplicate fixture id')
    seen.add(fixture.id)
    fixtures.push(fixture)
  }
  return fixtures
}

export function loadGoldenFixtures(directory = DEFAULT_CASES): readonly GoldenFixture[] {
  const names = readdirSync(directory)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
  return runFixtures(names.map((name) => parseJson(readFileSync(path.join(directory, name), 'utf8'))))
}
