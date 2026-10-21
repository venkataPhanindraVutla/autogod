import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type JournalState = 'pending' | 'sent'

export interface JournalEntry {
  capability: string
  key: string
  connector: string
  account: string
  /** Stamped on the provider message (email: the Message-ID) so a resume can find it. */
  client_id: string
  /** Hash of the arguments; the arguments themselves are never stored. */
  fingerprint: string
  state: JournalState
  /** Provider ids only (message id, draft id). No bodies or addresses. */
  outcome: unknown
}

export interface SendJournal {
  /** Returns the existing entry for (capability, key) or writes a new `pending` one before any provider call. */
  begin(input: { capability: string; key: string; connector: string; account: string; fingerprint: string }): {
    entry: JournalEntry
    created: boolean
  }
  complete(capability: string, key: string, outcome: unknown): void
  close(): void
}

export interface SendJournalOptions {
  /** Per-user runtime directory, injected by the app layer. Tests pass a temp directory. */
  dir: string
}

/**
 * Durable record of outbound mutations (B10 rules). The `pending` row is
 * committed before the connector is called, so a crash after the provider
 * accepted the message leaves evidence the resume path can reconcile instead
 * of sending a second time.
 */
export function openSendJournal(options: SendJournalOptions): SendJournal {
  mkdirSync(options.dir, { recursive: true, mode: 0o700 })
  const file = path.join(options.dir, 'send-journal.sqlite')
  // sqlite creates files with the process umask; create it ourselves at 0600 first.
  closeSync(openSync(file, 'a', 0o600))
  chmodSync(file, 0o600)
  const db = new DatabaseSync(file)
  db.exec('PRAGMA synchronous = FULL')
  db.exec(`CREATE TABLE IF NOT EXISTS send_journal (
    capability TEXT NOT NULL,
    key TEXT NOT NULL,
    connector TEXT NOT NULL,
    account TEXT NOT NULL,
    client_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    state TEXT NOT NULL,
    outcome TEXT,
    PRIMARY KEY (capability, key)
  )`)
  const select = db.prepare('SELECT * FROM send_journal WHERE capability = ? AND key = ?')
  const insert = db.prepare(
    'INSERT INTO send_journal (capability, key, connector, account, client_id, fingerprint, state, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)',
  )
  const update = db.prepare("UPDATE send_journal SET state = 'sent', outcome = ? WHERE capability = ? AND key = ?")

  function read(capability: string, key: string): JournalEntry | null {
    const row = select.get(capability, key) as Record<string, unknown> | undefined
    if (!row) return null
    return {
      capability: String(row.capability),
      key: String(row.key),
      connector: String(row.connector),
      account: String(row.account),
      client_id: String(row.client_id),
      fingerprint: String(row.fingerprint),
      state: row.state === 'sent' ? 'sent' : 'pending',
      outcome: typeof row.outcome === 'string' ? JSON.parse(row.outcome) : null,
    }
  }

  return {
    begin(input) {
      const existing = read(input.capability, input.key)
      if (existing) return { entry: existing, created: false }
      const clientId = `omnis-${randomUUID()}`
      insert.run(input.capability, input.key, input.connector, input.account, clientId, input.fingerprint, 'pending')
      return { entry: read(input.capability, input.key)!, created: true }
    },
    complete(capability, key, outcome) {
      update.run(JSON.stringify(outcome), capability, key)
    },
    close() {
      db.close()
    },
  }
}
