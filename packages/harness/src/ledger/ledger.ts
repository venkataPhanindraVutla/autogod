import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { RungSchema, TierSchema, type Rung, type Tier } from '@omnis/capability-spec'
import { z } from 'zod'
import { canonical, GENESIS, sha256 } from './canonical.js'
import { redact } from './redact.js'

const ApproverSchema = z.enum(['user', 'auto', 'voice'])

export const LedgerAppendSchema = z.object({
  timestamp: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/),
  node: z.string().min(1),
  tool: z.string().min(1),
  args: z.unknown(),
  result: z.unknown(),
  rung: RungSchema,
  tier: TierSchema,
  approver: ApproverSchema,
})
export type LedgerAppend = z.infer<typeof LedgerAppendSchema>

export interface LedgerRecord {
  seq: number
  timestamp: string
  node: string
  tool: string
  args: unknown
  result_digest: string
  rung: Rung
  tier: Tier
  approver: 'user' | 'auto' | 'voice'
  prev_hash: string
  hash: string
}

export type VerifyResult =
  | { ok: true; rows: number }
  | { ok: false; seq: number; reason: string }

interface StoredRow {
  seq: number
  timestamp: string
  node: string
  tool: string
  args_json: string
  result_digest: string
  rung: string
  tier: number
  approver: string
  prev_hash: string
  hash: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ledger (
  seq INTEGER PRIMARY KEY,
  timestamp TEXT NOT NULL,
  node TEXT NOT NULL,
  tool TEXT NOT NULL,
  args_json TEXT NOT NULL,
  result_digest TEXT NOT NULL,
  rung TEXT NOT NULL,
  tier INTEGER NOT NULL,
  approver TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS ledger_no_update
BEFORE UPDATE ON ledger
BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;
CREATE TRIGGER IF NOT EXISTS ledger_no_delete
BEFORE DELETE ON ledger
BEGIN
  SELECT RAISE(ABORT, 'ledger is append-only');
END;
`

function rowHash(prev: string, row: Omit<StoredRow, 'hash'>): string {
  return sha256(
    `${prev}\n${canonical({
      seq: row.seq,
      timestamp: row.timestamp,
      node: row.node,
      tool: row.tool,
      args_json: row.args_json,
      result_digest: row.result_digest,
      rung: row.rung,
      tier: row.tier,
      approver: row.approver,
      prev_hash: row.prev_hash,
    })}`,
  )
}

function readRows(db: DatabaseSync): StoredRow[] {
  return db.prepare('SELECT * FROM ledger ORDER BY seq ASC').all() as unknown as StoredRow[]
}

export function verifyDatabase(db: DatabaseSync): VerifyResult {
  const rows = readRows(db)
  let prev = GENESIS
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row) return { ok: false, seq: index + 1, reason: 'missing row' }
    if (row.seq !== index + 1) return { ok: false, seq: row.seq, reason: 'seq gap' }
    if (row.prev_hash !== prev) return { ok: false, seq: row.seq, reason: 'chain broken' }
    const expected = rowHash(prev, row)
    if (expected !== row.hash) return { ok: false, seq: row.seq, reason: 'hash mismatch' }
    prev = row.hash
  }
  return { ok: true, rows: rows.length }
}

export interface Ledger {
  append(entry: LedgerAppend): LedgerRecord
  verify(): VerifyResult
  exportTo(filePath: string): void
  close(): void
}

function toRecord(row: StoredRow): LedgerRecord {
  return {
    seq: row.seq,
    timestamp: row.timestamp,
    node: row.node,
    tool: row.tool,
    args: JSON.parse(row.args_json) as unknown,
    result_digest: row.result_digest,
    rung: RungSchema.parse(row.rung),
    tier: TierSchema.parse(row.tier),
    approver: ApproverSchema.parse(row.approver),
    prev_hash: row.prev_hash,
    hash: row.hash,
  }
}

/**
 * Append-only SQLite ledger. There is no update method: the triggers reject
 * SQL updates, and verify recomputes the chain. Undo is unavailable because
 * deleting a row would break the hash of every later row.
 */
export function openLedger(dbPath: string): Ledger {
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)

  return {
    append(entry) {
      const parsed = LedgerAppendSchema.parse(entry)
      const args = redact(parsed.args)
      const argsJson = canonical(args)
      const resultDigest = sha256(canonical(parsed.result))
      db.exec('BEGIN IMMEDIATE')
      try {
        const previous = db.prepare('SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1').get() as
          | { seq: number; hash: string }
          | undefined
        const seq = previous ? previous.seq + 1 : 1
        const prevHash = previous ? previous.hash : GENESIS
        const stored: Omit<StoredRow, 'hash'> = {
          seq,
          timestamp: parsed.timestamp,
          node: parsed.node,
          tool: parsed.tool,
          args_json: argsJson,
          result_digest: resultDigest,
          rung: parsed.rung,
          tier: parsed.tier,
          approver: parsed.approver,
          prev_hash: prevHash,
        }
        const hash = rowHash(prevHash, stored)
        db.prepare(
          `INSERT INTO ledger (
            seq, timestamp, node, tool, args_json, result_digest, rung, tier, approver, prev_hash, hash
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          stored.seq,
          stored.timestamp,
          stored.node,
          stored.tool,
          stored.args_json,
          stored.result_digest,
          stored.rung,
          stored.tier,
          stored.approver,
          stored.prev_hash,
          hash,
        )
        db.exec('COMMIT')
        return toRecord({ ...stored, hash })
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    verify() {
      return verifyDatabase(db)
    },
    exportTo(filePath) {
      const entries = readRows(db).map((row) => toRecord(row))
      fs.writeFileSync(filePath, `${JSON.stringify({ entries }, null, 2)}\n`)
    },
    close() {
      db.close()
    },
  }
}

/** Verify command. Opens the file, checks the chain, and closes it. */
export function verifyLedger(dbPath: string): VerifyResult {
  const db = new DatabaseSync(dbPath)
  try {
    return verifyDatabase(db)
  } finally {
    db.close()
  }
}
