import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ledgerNode, openLedger, type Ledger, type LedgerAppend } from './index.js'

const opened: Ledger[] = []
const dirs: string[] = []

afterEach(() => {
  while (opened.length > 0) opened.pop()?.close()
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

function seeded(count: number, taskOf: (index: number) => string = () => 't1'): Ledger {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnis-ledger-page-'))
  dirs.push(dir)
  const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
  opened.push(ledger)
  for (let index = 1; index <= count; index += 1) {
    const entry: LedgerAppend = {
      timestamp: `2026-10-20T12:00:${String(index % 60).padStart(2, '0')}Z`,
      node: ledgerNode(taskOf(index), `n${index}`),
      tool: 'example.echo',
      args: { password: 'hunter2', n: index },
      result: { ok: true },
      rung: 'T0',
      tier: 0,
      approver: 'auto',
    }
    ledger.append(entry)
  }
  return ledger
}

describe('T-503 ledger paging', () => {
  it('pages newest first and walks back with before_seq', () => {
    const ledger = seeded(7)
    const first = ledger.page({ limit: 3 })
    expect(first.records.map((row) => row.seq)).toEqual([7, 6, 5])
    expect(first.next_before_seq).toBe(5)
    const second = ledger.page({ limit: 3, before_seq: first.next_before_seq ?? 0 })
    expect(second.records.map((row) => row.seq)).toEqual([4, 3, 2])
    const last = ledger.page({ limit: 3, before_seq: second.next_before_seq ?? 0 })
    expect(last.records.map((row) => row.seq)).toEqual([1])
    expect(last.next_before_seq).toBeNull()
  })

  it('an exact fit has no next page, and the limit is capped at 100', () => {
    const ledger = seeded(3)
    expect(ledger.page({ limit: 3 }).next_before_seq).toBeNull()
    expect(seeded(105).page({ limit: 5000 }).records).toHaveLength(100)
  })

  it('filters by task and does not match a task id that is only a prefix', () => {
    const ledger = seeded(6, (index) => (index % 3 === 0 ? 't-10' : index % 2 === 0 ? 't-1' : 'other'))
    expect(ledger.page({ task_id: 't-1' }).records.map((row) => row.seq)).toEqual([4, 2])
    expect(ledger.page({ task_id: 't-10' }).records.map((row) => row.seq)).toEqual([6, 3])
    expect(ledger.page({ task_id: 'nope' }).records).toEqual([])
  })

  it('returns records exactly as stored: still redacted, hashes intact', () => {
    const ledger = seeded(2)
    const [newest, older] = ledger.page().records
    expect(JSON.stringify(newest?.args)).not.toContain('hunter2')
    expect(newest?.prev_hash).toBe(older?.hash)
  })

  it('the export is JSONL, oldest first, one stored record per line', () => {
    const ledger = seeded(3)
    const file = path.join(dirs[0] ?? '', 'out.jsonl')
    expect(ledger.exportJsonl(file)).toBe(3)
    const rows = fs.readFileSync(file, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line) as { seq: number; args: unknown })
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3])
    expect(fs.readFileSync(file, 'utf8')).not.toContain('hunter2')
    expect(() => ledger.exportJsonl(file)).toThrow()
  })
})
