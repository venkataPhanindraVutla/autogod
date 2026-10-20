import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openLedger, verifyLedger, type Ledger, type LedgerAppend } from './ledger.js'

const opened: Ledger[] = []
const dirs: string[] = []

afterEach(() => {
  while (opened.length > 0) opened.pop()?.close()
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnis-ledger-'))
  dirs.push(dir)
  return dir
}

function entry(overrides: Partial<LedgerAppend> = {}): LedgerAppend {
  return {
    timestamp: '2026-10-20T12:00:00Z',
    node: 'n1',
    tool: 'example.echo',
    args: { text: 'hello' },
    result: { ok: true },
    rung: 'T0',
    tier: 0,
    approver: 'auto',
    ...overrides,
  }
}

describe('T-006 audit ledger', () => {
  it('Append works', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    const first = ledger.append(entry())
    const second = ledger.append(entry({ node: 'n2', timestamp: '2026-10-20T12:00:01Z', approver: 'user' }))
    expect(first.seq).toBe(1)
    expect(second.seq).toBe(2)
    expect(second.prev_hash).toBe(first.hash)
    expect(first.hash).toHaveLength(64)
    expect(ledger.verify()).toEqual({ ok: true, rows: 2 })
    expect(verifyLedger(dbPath)).toEqual({ ok: true, rows: 2 })
  })

  it('tampering is detected by verify', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    ledger.append(entry({ args: { path: '/tmp/work/a.txt' } }))
    ledger.append(entry({ node: 'n2', timestamp: '2026-10-20T12:00:01Z' }))
    ledger.close()
    opened.pop()

    const db = new DatabaseSync(dbPath)
    db.exec('DROP TRIGGER IF EXISTS ledger_no_update')
    db.prepare("UPDATE ledger SET args_json = '{\"path\":\"/etc/passwd\"}' WHERE seq = 1").run()
    db.close()

    const result = verifyLedger(dbPath)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.seq).toBe(1)
      expect(result.reason).toBe('hash mismatch')
    }
  })

  it('arguments are redacted before write', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    const secret = 'sk-ledgersecretvalue'
    const record = ledger.append(
      entry({
        args: {
          password: 'hunter2',
          note: `token ${secret}`,
          shot: 'data:image/png;base64,AAAA',
          ref: '{{cred:github}}',
          file_body: 'the entire file',
        },
        result: { body: secret },
      }),
    )
    expect(JSON.stringify(record.args)).not.toContain(secret)
    expect(JSON.stringify(record.args)).not.toContain('hunter2')
    expect(JSON.stringify(record.args)).not.toContain('data:image/png;base64,AAAA')
    expect(JSON.stringify(record.args)).not.toContain('the entire file')
    expect(JSON.stringify(record.args)).toContain('{{cred:github}}')
    expect(record.result_digest).not.toContain(secret)
    const raw = fs.readFileSync(dbPath)
    expect(raw.includes(Buffer.from(secret))).toBe(false)
    expect(raw.includes(Buffer.from('hunter2'))).toBe(false)
    expect(raw.includes(Buffer.from('data:image/png;base64,AAAA'))).toBe(false)
    expect(ledger.verify().ok).toBe(true)
  })

  it('export produces a JSON file', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const exportPath = path.join(dir, 'ledger.json')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    ledger.append(entry({ args: { password: 'hunter2', text: 'kept' } }))
    ledger.exportTo(exportPath)
    expect(fs.existsSync(exportPath)).toBe(true)
    const parsed = JSON.parse(fs.readFileSync(exportPath, 'utf8')) as {
      entries: Array<{ seq: number; args: { text?: string; password?: string }; hash: string }>
    }
    expect(parsed.entries).toHaveLength(1)
    expect(parsed.entries[0]?.seq).toBe(1)
    expect(parsed.entries[0]?.args.text).toBe('kept')
    expect(parsed.entries[0]?.args.password).toBe('[redacted]')
    expect(parsed.entries[0]?.hash).toHaveLength(64)
    expect(fs.readFileSync(exportPath, 'utf8')).not.toContain('hunter2')
  })

  it('verify rejects a broken hash link', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'ledger.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    ledger.append(entry())
    ledger.append(entry({ node: 'n2', timestamp: '2026-10-20T12:00:01Z' }))
    ledger.close()
    opened.pop()
    const db = new DatabaseSync(dbPath)
    db.exec('DROP TRIGGER IF EXISTS ledger_no_update')
    db.prepare("UPDATE ledger SET prev_hash = ? WHERE seq = 2").run('f'.repeat(64))
    db.close()
    const result = verifyLedger(dbPath)
    expect(result).toMatchObject({ ok: false, seq: 2, reason: 'chain broken' })
  })

  it('append rejects an unknown approver and an empty ledger verifies', () => {
    const dir = tempDir()
    const dbPath = path.join(dir, 'empty.sqlite')
    const ledger = openLedger(dbPath)
    opened.push(ledger)
    expect(ledger.verify()).toEqual({ ok: true, rows: 0 })
    expect(() => ledger.append(entry({ approver: 'model' as 'auto' }))).toThrow()
    expect(ledger.verify()).toEqual({ ok: true, rows: 0 })
  })
})
