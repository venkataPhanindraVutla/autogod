import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createDiagnostics, DIAGNOSTICS_MAX_AGE_MS } from './index.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function setup(opts: { maxBytes?: number } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnis-diag-'))
  dirs.push(dir)
  const clock = { at: new Date('2026-10-22T10:00:00.000Z') }
  const diagnostics = createDiagnostics({ dataDir: dir, appVersion: '0.1.0', now: () => clock.at, ...opts })
  const file = path.join(dir, 'diagnostics.jsonl')
  const lines = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [])
  return { dir, clock, diagnostics, file, lines }
}

describe('T-503 diagnostics', () => {
  it('are off by default and write nothing while off', () => {
    const { dir, diagnostics, lines } = setup()
    expect(diagnostics.isEnabled()).toBe(false)
    expect(diagnostics.record({ kind: 'task.created' })).toBe(false)
    diagnostics.observe({ type: 'task.created', payload: { task_id: 't1' } })
    expect(lines()).toEqual([])
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('the choice survives a restart; a fresh data dir is off', () => {
    const { dir, diagnostics, clock } = setup()
    expect(diagnostics.setEnabled(true).enabled).toBe(true)
    expect(createDiagnostics({ dataDir: dir, appVersion: '0.1.0', now: () => clock.at }).isEnabled()).toBe(true)
    diagnostics.setEnabled(false)
    expect(createDiagnostics({ dataDir: dir, appVersion: '0.1.0', now: () => clock.at }).isEnabled()).toBe(false)
  })

  it('records only the allowlisted fields, with a timestamp and the app version', () => {
    const { diagnostics, lines } = setup()
    diagnostics.setEnabled(true)
    expect(diagnostics.record({ kind: 'node.finished', capability_id: 'fs.move', tier: 2, rung: 'T1', error_code: 'E_DENIED', duration_ms: 12, count: 1 })).toBe(true)
    expect(JSON.parse(lines()[0] ?? '')).toEqual({
      at: '2026-10-22T10:00:00.000Z',
      kind: 'node.finished',
      capability_id: 'fs.move',
      tier: 2,
      rung: 'T1',
      error_code: 'E_DENIED',
      duration_ms: 12,
      count: 1,
      app_version: '0.1.0',
    })
  })

  it('rejects an event with a field outside the allowlist; a path and text never reach the file', () => {
    const { diagnostics, file, lines } = setup()
    diagnostics.setEnabled(true)
    const path_ = '/Users/someone/Documents/taxes.pdf'
    const text = 'email alice@example.com about the layoff'
    expect(diagnostics.record({ kind: 'node.finished', capability_id: 'fs.move', path: path_, text })).toBe(false)
    expect(diagnostics.record({ kind: 'task.created', at: 'x', app_version: '9' })).toBe(false)
    expect(lines()).toEqual([])
    // Allowed fields cannot smuggle the values either: the patterns refuse them.
    expect(diagnostics.record({ kind: 'node.finished', capability_id: path_ })).toBe(false)
    expect(diagnostics.record({ kind: 'task.failed', error_code: text })).toBe(false)
    expect(diagnostics.record({ kind: 'nope' })).toBe(false)
    expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '').not.toMatch(/taxes|alice|layoff/)
  })

  it('maps task events to ids, tiers, codes, counts and timings only', () => {
    const { diagnostics, clock, lines } = setup()
    diagnostics.setEnabled(true)
    diagnostics.observe({ type: 'task.created', payload: { task_id: 't1', source: 'text', text_excerpt: 'delete ~/secret.txt' } })
    diagnostics.observe({ type: 'task.node_started', payload: { task_id: 't1', node_id: 'n1', capability_id: 'fs.trash', tier: 2 } })
    clock.at = new Date(clock.at.getTime() + 250)
    diagnostics.observe({
      type: 'task.node_finished',
      payload: { task_id: 't1', node_id: 'n1', capability_id: 'fs.trash', status: 'failed', tier: 2, rung: 'T0', undo_handle: '/Users/x/.Trash/a', summary: { ok: false, error_code: 'E_DENIED', scalars: {}, fields: [] } },
    })
    diagnostics.observe({ type: 'task.finished', payload: { task_id: 't1', nodes: [{ node_id: 'n1', status: 'failed', undo_handle: null }] } })
    diagnostics.observe({ type: 'task.failed', payload: { task_id: 't2', reason: 'could not open /Users/x/a.txt', error_code: 'E_TIMEOUT', node_id: null } })
    const events = lines().map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(events.map((event) => event.kind)).toEqual(['task.created', 'node.finished', 'task.finished', 'task.failed'])
    expect(events[1]).toMatchObject({ capability_id: 'fs.trash', tier: 2, rung: 'T0', error_code: 'E_DENIED', duration_ms: 250 })
    expect(events[2]).toMatchObject({ count: 1, duration_ms: 250 })
    expect(events[3]).toMatchObject({ error_code: 'E_TIMEOUT' })
    const raw = lines().join('\n')
    expect(raw).not.toMatch(/secret|\/Users|Trash|could not open/)
  })

  it('T-031 drops the reply of a finished task', () => {
    const { diagnostics, lines } = setup()
    diagnostics.setEnabled(true)
    diagnostics.observe({ type: 'task.finished', payload: { task_id: 't1', nodes: [{ node_id: 'n1', status: 'succeeded', undo_handle: null }], reply: 'Battery is at 82 percent' } })
    const raw = lines().join('\n')
    expect(raw).toContain('task.finished')
    expect(raw).not.toMatch(/Battery|82|reply/)
  })

  it('retention drops events older than 30 days', () => {
    const { diagnostics, clock, lines } = setup()
    diagnostics.setEnabled(true)
    diagnostics.record({ kind: 'task.created' })
    clock.at = new Date(clock.at.getTime() + DIAGNOSTICS_MAX_AGE_MS - 1000)
    diagnostics.record({ kind: 'task.refused' })
    expect(lines()).toHaveLength(2)
    // More than a day has passed since the last check, and the first event is now past 30 days.
    clock.at = new Date(clock.at.getTime() + 2000 + 24 * 60 * 60 * 1000)
    diagnostics.record({ kind: 'task.aborted' })
    expect(lines().map((line) => (JSON.parse(line) as { kind: string }).kind)).toEqual(['task.refused', 'task.aborted'])
  })

  it('retention keeps the file under the size cap, dropping the oldest first', () => {
    const { diagnostics, file, lines } = setup({ maxBytes: 1000 })
    diagnostics.setEnabled(true)
    for (let index = 0; index < 20; index += 1) diagnostics.record({ kind: 'node.finished', capability_id: 'fs.move', count: index })
    expect(fs.statSync(file).size).toBeLessThanOrEqual(1000)
    const counts = lines().map((line) => (JSON.parse(line) as { count: number }).count)
    expect(counts.length).toBeGreaterThan(0)
    expect(counts.length).toBeLessThan(20)
    expect(counts.at(-1)).toBe(19)
    expect(counts).toEqual([...counts].sort((a, b) => a - b))
  })

  it('export writes a bundle under <dataDir>/exports and never overwrites', () => {
    const { dir, diagnostics } = setup()
    diagnostics.setEnabled(true)
    diagnostics.record({ kind: 'task.created' })
    const bundle = diagnostics.exportBundle()
    expect(bundle.events).toBe(1)
    expect(path.relative(path.join(dir, 'exports'), bundle.path).startsWith('..')).toBe(false)
    expect(path.basename(bundle.path)).toMatch(/^diagnostics-\d{8}T\d{9}Z\.jsonl$/)
    expect(fs.readFileSync(bundle.path, 'utf8')).toContain('task.created')
    expect(() => diagnostics.exportBundle()).toThrow()
  })
})
