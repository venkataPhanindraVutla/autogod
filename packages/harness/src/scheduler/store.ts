/**
 * Trigger persistence (node:sqlite). Holds configuration, the enabled flag and
 * the cursors needed to survive a restart (next timer run, ids already seen).
 * It never stores event payload text: email subjects, file names and calendar
 * titles are untrusted and only ever travel in memory to `task.submit`.
 */
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { TriggerConfigSchema, TriggerKindSchema, TriggerTargetSchema, type TriggerConfig, type TriggerKind, type TriggerTarget } from '../ipc/index.js'

export interface TriggerState {
  /** Timer: ISO time of the next run. Null once a one-shot has run. */
  nextRunAt: string | null
  /** Email message ids and calendar event keys already acted on, newest last. Bounded. */
  seen: string[]
  /** Email: the first poll after enabling only records what is already there. */
  baselined: boolean
}

export interface TriggerRecord {
  id: string
  name: string
  kind: TriggerKind
  config: TriggerConfig
  target: TriggerTarget
  enabled: boolean
  createdAt: string
  lastFiredAt: string | null
  state: TriggerState
}

export interface TriggerStore {
  insert(record: TriggerRecord): void
  get(id: string): TriggerRecord | undefined
  update(id: string, patch: Partial<Pick<TriggerRecord, 'enabled' | 'lastFiredAt' | 'state'>>): TriggerRecord
  remove(id: string): boolean
  list(): TriggerRecord[]
  close(): void
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS trigger_def (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  config_json TEXT NOT NULL,
  target_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_fired_at TEXT,
  state_json TEXT NOT NULL
);
`

export const SEEN_CAP = 500

const StateSchema = z.object({
  nextRunAt: z.string().nullable(),
  seen: z.array(z.string()).max(SEEN_CAP),
  baselined: z.boolean(),
})

export const EMPTY_STATE: TriggerState = { nextRunAt: null, seen: [], baselined: false }

function parse(text: unknown): unknown {
  try {
    return JSON.parse(String(text))
  } catch {
    throw new Error('trigger row is unreadable')
  }
}

function toRecord(row: Record<string, unknown>): TriggerRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: TriggerKindSchema.parse(row.kind),
    config: TriggerConfigSchema.parse(parse(row.config_json)),
    target: TriggerTargetSchema.parse(parse(row.target_json)),
    enabled: Number(row.enabled) === 1,
    createdAt: String(row.created_at),
    lastFiredAt: row.last_fired_at === null ? null : String(row.last_fired_at),
    state: StateSchema.parse(parse(row.state_json)),
  }
}

export function openTriggerStore(dbPath: string): TriggerStore {
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  let closed = false
  const get = (id: string): TriggerRecord | undefined => {
    const row = db.prepare('SELECT * FROM trigger_def WHERE id = ?').get(id) as Record<string, unknown> | undefined
    return row ? toRecord(row) : undefined
  }
  return {
    insert(record) {
      db.prepare(
        `INSERT INTO trigger_def (id, name, kind, config_json, target_json, enabled, created_at, last_fired_at, state_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.name,
        record.kind,
        JSON.stringify(record.config),
        JSON.stringify(record.target),
        record.enabled ? 1 : 0,
        record.createdAt,
        record.lastFiredAt,
        JSON.stringify(record.state),
      )
    },
    get,
    update(id, patch) {
      const current = get(id)
      if (!current) throw new Error('unknown trigger')
      const next = { ...current, ...patch }
      db.prepare('UPDATE trigger_def SET enabled = ?, last_fired_at = ?, state_json = ? WHERE id = ?').run(
        next.enabled ? 1 : 0,
        next.lastFiredAt,
        JSON.stringify(next.state),
        id,
      )
      return next
    },
    remove(id) {
      return Number(db.prepare('DELETE FROM trigger_def WHERE id = ?').run(id).changes) > 0
    },
    list() {
      return (db.prepare('SELECT * FROM trigger_def ORDER BY rowid ASC').all() as Array<Record<string, unknown>>).map(toRecord)
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
