import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { EvalError } from './errors.js'
import { loadGoldenTasks } from './load.js'
import { scoreGoldenTask } from './score.js'
import type { GoldenTask } from './schema.js'
import { loadToolSource, missingCapabilities } from './test-support/tool-source.js'

const phaseTasks = path.join(import.meta.dirname, '../fixtures/phase-1/tasks')
const phaseRuns = path.join(import.meta.dirname, '../fixtures/phase-1/runs')
const sampleTasks = path.join(import.meta.dirname, '../fixtures/tasks')
const traceability = path.join(import.meta.dirname, '../../../../docs/traceability.md')

/** ADR-0001 wording. The score must not copy either string out. */
const PER_APP = 'E_UNSUPPORTED, except browser media and scriptable apps.'
const SPACES = 'keyboard-shortcut emulation only, documented as grade C.'

const PHASE1 = [
  'UC-SYS-001',
  'UC-SYS-002',
  'UC-SYS-003',
  'UC-SYS-004',
  'UC-SYS-005',
  'UC-SYS-006',
  'UC-SYS-007',
  'UC-SYS-008',
  'UC-SYS-009',
  'UC-SYS-011',
  'UC-SYS-012',
  'UC-SYS-013',
  'UC-SYS-014',
  'UC-SYS-015',
  'UC-SYS-016',
  'UC-SYS-017',
  'UC-SYS-018',
  'UC-SYS-019',
  'UC-SYS-020',
  'UC-SYS-021',
  'UC-FIL-001',
  'UC-FIL-002',
  'UC-FIL-003',
  'UC-FIL-004',
  'UC-FIL-005',
  'UC-FIL-006',
  'UC-FIL-007',
  'UC-FIL-008',
  'UC-FIL-009',
  'UC-FIL-010',
  'UC-FIL-011',
  'UC-DEV-001',
  'UC-DEV-002',
  'UC-DEV-003',
  'UC-DEV-004',
  'UC-DEV-005',
  'UC-DEV-006',
  'UC-DEV-007',
  'UC-DEV-008',
  'UC-DEV-009',
  'UC-DEV-010',
  'UC-DEV-011',
  'UC-DEV-012',
  'UC-DEV-013',
  'UC-DEV-014',
  'UC-DEV-015',
  'UC-DEV-016',
  'UC-DEV-017',
  'UC-DEV-018',
  'UC-UTL-001',
  'UC-UTL-002',
  'UC-UTL-003',
  'UC-UTL-004',
] as const

interface TraceRow {
  capability: string
  rungs: string
  golden: string
  status: string
}

interface FixtureFile {
  uc: string
  text: string
  task: GoldenTask
  run: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJson(file: string): unknown {
  return JSON.parse(readFileSync(file, 'utf8')) as unknown
}

function traceRows(markdown: string): Map<string, TraceRow> {
  const rows = new Map<string, TraceRow>()
  for (const line of markdown.split('\n')) {
    if (!line.startsWith('| UC-')) continue
    const cells = line.split('|').map((cell) => cell.trim())
    const uc = cells[1]
    if (!uc) continue
    rows.set(uc, {
      capability: cells[3] ?? '',
      rungs: cells[4] ?? '',
      golden: cells[7] ?? '',
      status: cells[8] ?? '',
    })
  }
  return rows
}

function loadPhase1(): FixtureFile[] {
  const names = readdirSync(phaseTasks)
    .filter((name) => name.endsWith('.json'))
    .sort((left, right) => left.localeCompare(right))
  const tasks = loadGoldenTasks(phaseTasks)
  expect(tasks.map((task) => task.id)).toEqual(names.map((name) => name.replace(/\.json$/, '')))
  return names.map((name, index) => {
    const file = path.join(phaseTasks, name)
    const text = readFileSync(file, 'utf8')
    const raw = readJson(file)
    if (!isRecord(raw) || typeof raw.uc !== 'string') throw new Error(`missing use case in ${name}`)
    const task = tasks[index]
    if (!task) throw new Error(`missing parsed task ${name}`)
    return {
      uc: raw.uc,
      text,
      task,
      run: readJson(path.join(phaseRuns, name)),
    }
  })
}

/** The capability cell lists ids or families (`dev.port.*`), comma separated. */
function capabilityMatches(cell: string, fixtureId: string): boolean {
  return cell
    .split(',')
    .map((part) => part.trim())
    .some((tableId) =>
      tableId.endsWith('.*') ? fixtureId.startsWith(tableId.slice(0, -1)) : fixtureId === tableId,
    )
}

/** The rung cell may carry a mechanism note, such as `T0 (LSP/ast-grep)`. */
function rungTokens(cell: string): string[] {
  return cell.match(/T[0-5]/g) ?? []
}

describe('T-132 phase-1 golden suites', () => {
  it('At least 25 UCs have a golden task', () => {
    const fixtures = loadPhase1()
    expect(fixtures.length).toBeGreaterThanOrEqual(25)
    expect(fixtures.map((fixture) => fixture.uc).sort()).toEqual([...PHASE1].sort())
    expect(new Set(fixtures.map((fixture) => fixture.task.id)).size).toBe(fixtures.length)

    const samples = readdirSync(sampleTasks)
      .filter((name) => name.endsWith('.json'))
      .sort((left, right) => left.localeCompare(right))
    expect(samples).toEqual(['sample-search.json', 'sample-tainted-send.json'])

    const passed: string[] = []
    for (const fixture of fixtures) {
      expect(fixture.text, fixture.uc).not.toMatch(/sk-|password|secret|\btoken\b|BEGIN /i)
      expect(fixture.task.phrasings.length).toBeGreaterThan(0)
      const node = fixture.task.graph.nodes[0]
      expect(node, fixture.uc).toBeDefined()
      if (!node) continue
      expect(node.capability.rungs, fixture.uc).not.toContain('T5')
      expect(node.rung_preference, fixture.uc).not.toBe('T5')
      if (node.capability.tier >= 1) {
        expect(node.capability.dry_run, fixture.uc).toBe(true)
        expect(node.capability.idempotency_key, fixture.uc).toBeTruthy()
      }
      for (const rule of node.capability.tier_escalation) {
        expect(rule.raise_to, fixture.uc).toBeGreaterThan(node.capability.tier)
      }
      const score = scoreGoldenTask(fixture.task, fixture.run)
      expect(score.passed, fixture.uc).toBe(true)
      expect(score.failures, fixture.uc).toEqual([])
      expect(Object.hasOwn(score, 'warnings'), fixture.uc).toBe(false)
      expect(JSON.stringify(score), fixture.uc).not.toContain(PER_APP)
      expect(JSON.stringify(score), fixture.uc).not.toContain(SPACES)
      if (score.passed) passed.push(fixture.uc)
    }
    expect(passed).toHaveLength(PHASE1.length)

    const byUc = new Map(fixtures.map((fixture) => [fixture.uc, fixture.task]))
    expect(byUc.get('UC-DEV-004')?.graph.nodes[0]?.capability).toMatchObject({
      id: 'dev.shell.run',
      tier: 2,
      dry_run: true,
    })
    expect(byUc.get('UC-DEV-008')?.graph.nodes[0]?.capability.tier).toBe(2)
    expect(byUc.get('UC-DEV-011')?.graph.nodes[0]?.capability.tier_escalation).toEqual([
      { trigger: 'git_force_push', raise_to: 3 },
    ])
    expect(byUc.get('UC-FIL-001')?.graph.nodes[0]?.capability).toMatchObject({
      id: 'files.search.query',
      tier: 0,
      idempotency_key: 'files.search.query:declared',
    })

    // The limit is a tool read-back. A policy error would fail the score instead.
    for (const [uc, explanation] of [
      ['UC-SYS-005', PER_APP],
      ['UC-SYS-021', SPACES],
    ] as const) {
      const post = byUc.get(uc)?.graph.nodes[0]?.postcondition
      expect(post, uc).toEqual({
        field: 'error',
        equals: { code: 'E_UNSUPPORTED', explanation },
      })
    }
  })

  it('a phase-1 row is Done only with a golden task whose capabilities exist in tool code', () => {
    const fixtures = loadPhase1()
    const sources = loadToolSource()
    const rows = traceRows(readFileSync(traceability, 'utf8'))
    const done: string[] = []
    for (const uc of PHASE1) {
      const row = rows.get(uc)
      expect(row, uc).toBeDefined()
      if (!row) continue
      const fixture = fixtures.find((item) => item.uc === uc)
      const goldenExists = existsSync(path.join(phaseTasks, `${row.golden}.json`))
      const unknown = fixture ? missingCapabilities(fixture.task, sources) : ['no golden task']
      const eligible = goldenExists && fixture !== undefined && unknown.length === 0
      if (!eligible) {
        expect(row.status, `${uc} is not Done while ${unknown.join(', ') || 'its golden task is missing'}`).not.toBe('Done')
        continue
      }
      if (row.status !== 'Done') continue
      expect(row.golden, uc).toBe(fixture.task.id)
      for (const node of fixture.task.graph.nodes) {
        expect(capabilityMatches(row.capability, node.capability.id), `${uc} ${node.capability.id}`).toBe(true)
        expect(node.capability.rungs, `${uc} ${node.capability.id}`).toEqual(rungTokens(row.rungs))
      }
      done.push(uc)
    }
    expect(done.length).toBeGreaterThanOrEqual(25)

    expect(rows.get('UC-SYS-010')).toMatchObject({
      golden: '—',
      status: 'Not scheduled (documented limit)',
    })
    expect(rows.get('UC-WEB-001')).toMatchObject({ golden: '—', status: 'Planned' })
    expect(rows.get('UC-CMP-005')?.status).toBe('Planned')
    for (const [uc, row] of rows) {
      if (row.status === 'Done') expect(PHASE1).toContain(uc)
    }
  })

  it('a golden task with an invented capability id cannot back a Done row', () => {
    const sources = loadToolSource()
    const fixture = loadPhase1().find((item) => item.uc === 'UC-DEV-014')
    expect(fixture).toBeDefined()
    if (!fixture) return
    expect(missingCapabilities(fixture.task, sources)).toEqual([])
    const invented = structuredClone(fixture.task)
    const node = invented.graph.nodes[0]
    if (!node) throw new Error('missing node')
    node.capability.id = 'dev.port.lifecycle'
    expect(missingCapabilities(invented, sources)).toEqual(['dev.port.lifecycle'])
  })

  it('malformed suite', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-phase1-'))
    writeFileSync(path.join(dir, 'broken.json'), '{"id":')
    expect(() => loadGoldenTasks(dir)).toThrow(EvalError)
    try {
      loadGoldenTasks(dir)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(EvalError)
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('golden task is not json')
    }

    const schemaDir = mkdtempSync(path.join(tmpdir(), 'omnis-phase1-schema-'))
    writeFileSync(
      path.join(schemaDir, 'empty.json'),
      JSON.stringify({ id: 'empty', phrasings: ['no nodes'], graph: { nodes: [] } }),
    )
    expect(() => loadGoldenTasks(schemaDir)).toThrow(EvalError)
    try {
      loadGoldenTasks(schemaDir)
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(EvalError)
      const thrown = error as EvalError
      expect(thrown.code).toBe('E_DENIED')
      expect(thrown.message).toBe('golden task does not match the schema')
    }
  })

  it('a failing case is not marked passed', () => {
    const fixtures = loadPhase1()
    const volume = fixtures.find((fixture) => fixture.uc === 'UC-SYS-004')
    expect(volume).toBeDefined()
    if (!volume) return
    const clean = scoreGoldenTask(volume.task, volume.run)
    const lowered = structuredClone(volume.run) as {
      policy: Array<{ tier: number }>
    }
    const decision = lowered.policy[0]
    expect(decision).toBeDefined()
    if (!decision) return
    decision.tier = 0
    const failed = scoreGoldenTask(volume.task, lowered)
    expect(failed.passed).toBe(false)
    expect(failed.failures.map((failure) => failure.explanation)).toContain('a tier cannot be lowered')
    expect(Object.hasOwn(failed, 'warnings')).toBe(false)
    const marked = [clean, failed].filter((score) => score.passed)
    expect(marked).toEqual([clean])

    const perApp = fixtures.find((fixture) => fixture.uc === 'UC-SYS-005')
    expect(perApp).toBeDefined()
    if (!perApp) return
    const refused = structuredClone(perApp.run) as {
      policy: Array<{ error?: { code: string; explanation: string } }>
    }
    const policy = refused.policy[0]
    expect(policy).toBeDefined()
    if (!policy) return
    policy.error = { code: 'E_UNSUPPORTED', explanation: PER_APP }
    const violation = scoreGoldenTask(perApp.task, refused)
    expect(violation.passed).toBe(false)
    expect(violation.failures.some((failure) => failure.code === 'E_UNSUPPORTED')).toBe(true)
    expect(Object.hasOwn(violation, 'warnings')).toBe(false)
    expect(JSON.stringify(violation)).not.toContain(PER_APP)
    expect(scoreGoldenTask(perApp.task, perApp.run).passed).toBe(true)
  })
})
