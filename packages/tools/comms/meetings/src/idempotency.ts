import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { IdempotencyRecord, IdempotencyStore } from './ports.js'

/** SQLite under the per-user runtime directory; synchronous writes complete before `begin` returns. */
export function createSqliteIdempotencyStore(file: string): IdempotencyStore {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(file)
  db.exec(
    'CREATE TABLE IF NOT EXISTS meeting_actions (key TEXT PRIMARY KEY, status TEXT NOT NULL, fingerprint TEXT NOT NULL, outcome TEXT)',
  )
  return {
    get(key) {
      const row = db.prepare('SELECT status, fingerprint, outcome FROM meeting_actions WHERE key = ?').get(key) as
        | IdempotencyRecord
        | undefined
      return row ? { status: row.status, fingerprint: row.fingerprint, outcome: row.outcome } : null
    },
    begin(key, fingerprint) {
      db.prepare('INSERT INTO meeting_actions (key, status, fingerprint, outcome) VALUES (?, ?, ?, NULL)').run(
        key,
        'pending',
        fingerprint,
      )
    },
    complete(key, outcome) {
      db.prepare("UPDATE meeting_actions SET status = 'done', outcome = ? WHERE key = ?").run(outcome, key)
    },
  }
}

/** For callers that have no durable path yet; tests that do not exercise crashes use it. */
export function createMemoryIdempotencyStore(): IdempotencyStore {
  const rows = new Map<string, IdempotencyRecord>()
  return {
    get: (key) => rows.get(key) ?? null,
    begin: (key, fingerprint) => void rows.set(key, { status: 'pending', fingerprint, outcome: null }),
    complete(key, outcome) {
      const row = rows.get(key)
      if (row) rows.set(key, { ...row, status: 'done', outcome })
    },
  }
}
