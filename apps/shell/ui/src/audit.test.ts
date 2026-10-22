import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createDiagnosticsController, createLedgerController, taskOfNode, verificationText } from './panels/auditController'
import { DiagnosticsPanel } from './panels/DiagnosticsPanel'
import { LedgerPanel } from './panels/LedgerPanel'
import { createFakeBridge } from './testing/fakeBridge'

const record = (seq: number, node = 't1/n1') => ({
  seq,
  timestamp: `2026-10-20T12:00:0${seq}Z`,
  node,
  tool: 'fs.trash',
  args: { path: '~/a' },
  result_digest: 'abcdef0123456789',
  rung: 'T0',
  tier: 2,
  approver: 'user' as const,
  prev_hash: 'p',
  hash: 'h',
})

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('T-503 ledger panel', () => {
  it('shows the columns, the verification status as a polite status region, and no edit or delete control', () => {
    const fake = createFakeBridge({ 'ledger.verify': () => ({ ok: true, rows: 1 }), 'ledger.page': () => ({ records: [record(1)], next_before_seq: null }) })
    const controller = createLedgerController(fake.bridge)
    const html = renderToStaticMarkup(
      createElement(LedgerPanel, { view: { ...controller.getView(), verification: 'Verified', verified: true, rows: [{ seq: 1, time: 't', task: 't1', capability: 'fs.trash', tier: 2, rung: 'T0', approver: 'user', outcome: 'abcdef01' }] } }),
    )
    for (const column of ['Time', 'Task', 'Capability', 'Tier', 'Rung', 'Approver', 'Outcome']) expect(html).toContain(`>${column}</th>`)
    expect(html).toMatch(/role="status"[^>]*aria-live="polite"/)
    expect(html).toContain('Verified')
    expect(html).toContain('>Export</button>')
    expect(html).not.toMatch(/Delete|Edit|Remove|Clear/)
  })

  it('open() verifies and loads the newest page; a broken chain fixture reads "Chain broken at #N"', async () => {
    const fake = createFakeBridge({
      'ledger.verify': () => ({ ok: false, seq: 3, reason: 'hash mismatch' }),
      'ledger.page': () => ({ records: [record(4, 't2/n1'), record(3)], next_before_seq: 3 }),
    })
    const controller = createLedgerController(fake.bridge)
    controller.actions.open()
    await settle()
    const view = controller.getView()
    expect(view.verification).toBe('Chain broken at #3')
    expect(view.verified).toBe(false)
    expect(view.rows.map((row) => [row.seq, row.task, row.outcome])).toEqual([[4, 't2', 'abcdef01'], [3, 't1', 'abcdef01']])
    expect(view.hasMore).toBe(true)
    const html = renderToStaticMarkup(createElement(LedgerPanel, { view }))
    expect(html).toContain('Chain broken at #3')
    expect(html).toContain('data-verification="broken"')
    expect(verificationText({ ok: true, rows: 2 })).toBe('Verified')
  })

  it('pages with before_seq and filters by task', async () => {
    const fake = createFakeBridge({
      'ledger.verify': () => ({ ok: true, rows: 3 }),
      'ledger.page': (params) => ((params as { before_seq?: number }).before_seq ? { records: [record(1)], next_before_seq: null } : { records: [record(3), record(2)], next_before_seq: 2 }),
    })
    const controller = createLedgerController(fake.bridge)
    controller.actions.open()
    await settle()
    controller.actions.loadMore()
    await settle()
    expect(controller.getView().rows.map((row) => row.seq)).toEqual([3, 2, 1])
    expect(controller.getView().hasMore).toBe(false)
    controller.actions.filterByTask('t1')
    await settle()
    const pageCalls = fake.calls.filter((call) => call.method === 'ledger.page').map((call) => call.params)
    expect(pageCalls).toEqual([{ limit: 50 }, { limit: 50, before_seq: 2 }, { limit: 50, task_id: 't1' }])
  })

  it('Export asks the daemon for the file and reveals it in Finder; the UI never picks the path', async () => {
    const revealed: string[] = []
    const fake = createFakeBridge({ 'ledger.export': () => ({ path: '/home/.omnis/exports/ledger-1.jsonl', rows: 2 }) })
    const bridge = { ...fake.bridge, revealInFinder: async (path: string) => void revealed.push(path) }
    const controller = createLedgerController(bridge)
    controller.actions.exportLedger()
    await settle()
    expect(fake.calls).toEqual([{ method: 'ledger.export', params: {} }])
    expect(revealed).toEqual(['/home/.omnis/exports/ledger-1.jsonl'])
    expect(controller.getView().exportedPath).toBe('/home/.omnis/exports/ledger-1.jsonl')
  })

  it('a failure shows as an alert and keeps the rows', async () => {
    const fake = createFakeBridge({
      'ledger.verify': () => ({ ok: true, rows: 0 }),
      'ledger.page': () => {
        throw new Error('the ledger is unavailable')
      },
    })
    const controller = createLedgerController(fake.bridge)
    controller.actions.open()
    await settle()
    expect(controller.getView().notice).toBe('the ledger is unavailable')
    expect(renderToStaticMarkup(createElement(LedgerPanel, { view: controller.getView() }))).toContain('role="alert"')
  })

  it('task ids come from the node field', () => {
    expect(taskOfNode('abc/n1')).toBe('abc')
    expect(taskOfNode('n1')).toBe('-')
  })
})

describe('T-503 diagnostics panel', () => {
  it('is off by default and the toggle sends click or key, never voice', async () => {
    const fake = createFakeBridge({
      'diagnostics.status': () => ({ enabled: false, events: 0, bytes: 0 }),
      'settings.diagnostics': (params) => ({ enabled: (params as { enabled: boolean }).enabled, events: 0, bytes: 0 }),
    })
    const controller = createDiagnosticsController(fake.bridge)
    controller.actions.open()
    await settle()
    expect(controller.getView().enabled).toBe(false)
    expect(renderToStaticMarkup(createElement(DiagnosticsPanel, { view: controller.getView() }))).toContain('aria-checked="false"')
    controller.actions.setEnabled(true, 'key')
    await settle()
    expect(controller.getView().enabled).toBe(true)
    expect(fake.calls.at(-1)).toEqual({ method: 'settings.diagnostics', params: { enabled: true, method: 'key' } })
    const html = renderToStaticMarkup(createElement(DiagnosticsPanel, { view: controller.getView() }))
    expect(html).toContain('aria-checked="true"')
    expect(html).toContain('Export diagnostics')
    expect(html).toContain('Nothing is uploaded')
  })

  it('export reveals the bundle', async () => {
    const revealed: string[] = []
    const fake = createFakeBridge({ 'diagnostics.export': () => ({ path: '/d/exports/diagnostics-1.jsonl', events: 3 }) })
    const controller = createDiagnosticsController({ ...fake.bridge, revealInFinder: async (path: string) => void revealed.push(path) })
    controller.actions.exportBundle()
    await settle()
    expect(revealed).toEqual(['/d/exports/diagnostics-1.jsonl'])
  })
})
