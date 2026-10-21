/**
 * Per-node checkpoint. Args, before/after, and error text are not stored:
 * those fields can carry a secret, a file body, or a screenshot, and resume
 * receives the graph again from the caller.
 */
import { DatabaseSync } from 'node:sqlite'
import { ErrorCodeSchema, RungSchema, TierSchema, type ErrorCode, type Rung, type Tier } from '@omnis/capability-spec'
import { redact } from '@omnis/shared'
import { z } from 'zod'
import { UntrustedSourceSchema, type TaintSnapshot } from '../taint/index.js'
import { ExecutorError } from './errors.js'

const TASK_STATUSES = ['running', 'succeeded', 'failed', 'aborted'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export interface StoredNode {
  nodeId: string
  status: 'succeeded' | 'failed'
  rung: Rung | null
  tier: Tier
  undoHandle: string | null
  errorCode: ErrorCode | null
}

export interface CheckpointSnapshot {
  status: TaskStatus | null
  nodes: StoredNode[]
}

export interface CheckpointStore {
  load(taskId: string): CheckpointSnapshot
  putNode(taskId: string, node: StoredNode): void
  setStatus(taskId: string, status: TaskStatus): void
  /** Taint fingerprints (hashes and origin, never the text) so a resumed run is still gated. */
  loadTaint(taskId: string): TaintSnapshot[]
  putTaint(taskId: string, snapshot: TaintSnapshot): void
  close(): void
}

const RowSchema = z.object({
  node_id: z.string().min(1),
  status: z.enum(['succeeded', 'failed']),
  rung: z.string().nullable(),
  tier: z.number(),
  undo_handle: z.string().nullable(),
  error_code: z.string().nullable(),
})

const TaintRowSchema = z.object({
  id: z.string().min(1),
  source: UntrustedSourceSchema,
  label: z.string().min(1),
  grams: z.array(z.string()),
  entities: z.array(z.string()),
})

const SCHEMA = `
CREATE TABLE IF NOT EXISTS task_checkpoint (
  task_id TEXT PRIMARY KEY,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS node_checkpoint (
  task_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  status TEXT NOT NULL,
  rung TEXT,
  tier INTEGER NOT NULL,
  undo_handle TEXT,
  error_code TEXT,
  PRIMARY KEY (task_id, node_id)
);
CREATE TABLE IF NOT EXISTS taint_checkpoint (
  task_id TEXT NOT NULL,
  taint_id TEXT NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY (task_id, taint_id)
);
`

function handleForStore(handle: string | null): string | null {
  if (handle === null) return null
  const redacted = redact(handle)
  return typeof redacted === 'string' ? redacted : null
}

function readNode(row: Record<string, unknown>): StoredNode {
  const parsed = RowSchema.safeParse(row)
  if (!parsed.success) throw new ExecutorError('checkpoint row is unreadable')
  const rung = parsed.data.rung === null ? null : RungSchema.safeParse(parsed.data.rung)
  if (rung !== null && !rung.success) throw new ExecutorError('checkpoint row is unreadable')
  const tier = TierSchema.safeParse(parsed.data.tier)
  if (!tier.success) throw new ExecutorError('checkpoint row is unreadable')
  const errorCode =
    parsed.data.error_code === null ? null : ErrorCodeSchema.safeParse(parsed.data.error_code)
  if (errorCode !== null && !errorCode.success) throw new ExecutorError('checkpoint row is unreadable')
  return {
    nodeId: parsed.data.node_id,
    status: parsed.data.status,
    rung: rung === null ? null : rung.data,
    tier: tier.data,
    undoHandle: parsed.data.undo_handle,
    errorCode: errorCode === null ? null : errorCode.data,
  }
}

export function openCheckpointStore(dbPath: string): CheckpointStore {
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  let closed = false

  const commit = (write: () => void): void => {
    db.exec('BEGIN IMMEDIATE')
    try {
      write()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    load(taskId) {
      const task = db.prepare('SELECT status FROM task_checkpoint WHERE task_id = ?').get(taskId) as
        | { status: unknown }
        | undefined
      let status: TaskStatus | null = null
      if (task) {
        const parsed = z.enum(TASK_STATUSES).safeParse(task.status)
        if (!parsed.success) throw new ExecutorError('checkpoint status is unreadable')
        status = parsed.data
      }
      const rows = db
        .prepare(
          'SELECT node_id, status, rung, tier, undo_handle, error_code FROM node_checkpoint WHERE task_id = ? ORDER BY node_id ASC',
        )
        .all(taskId)
      return { status, nodes: rows.map((row) => readNode(row)) }
    },
    putNode(taskId, node) {
      const rung = node.rung === null ? null : RungSchema.parse(node.rung)
      const tier = TierSchema.parse(node.tier)
      const errorCode = node.errorCode === null ? null : ErrorCodeSchema.parse(node.errorCode)
      commit(() => {
        db.prepare(
          `INSERT INTO node_checkpoint (task_id, node_id, status, rung, tier, undo_handle, error_code)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(task_id, node_id) DO UPDATE SET
             status = excluded.status,
             rung = excluded.rung,
             tier = excluded.tier,
             undo_handle = excluded.undo_handle,
             error_code = excluded.error_code`,
        ).run(taskId, node.nodeId, node.status, rung, tier, handleForStore(node.undoHandle), errorCode)
      })
    },
    setStatus(taskId, status) {
      const parsed = z.enum(TASK_STATUSES).parse(status)
      commit(() => {
        db.prepare(
          `INSERT INTO task_checkpoint (task_id, status) VALUES (?, ?)
           ON CONFLICT(task_id) DO UPDATE SET status = excluded.status`,
        ).run(taskId, parsed)
      })
    },
    loadTaint(taskId) {
      const rows = db
        .prepare('SELECT record_json FROM taint_checkpoint WHERE task_id = ? ORDER BY rowid ASC')
        .all(taskId) as Array<{ record_json: unknown }>
      return rows.map((row) => {
        try {
          return TaintRowSchema.parse(JSON.parse(String(row.record_json)))
        } catch {
          throw new ExecutorError('taint checkpoint is unreadable')
        }
      })
    },
    putTaint(taskId, snapshot) {
      const parsed = TaintRowSchema.parse(snapshot)
      commit(() => {
        db.prepare(
          `INSERT INTO taint_checkpoint (task_id, taint_id, record_json) VALUES (?, ?, ?)
           ON CONFLICT(task_id, taint_id) DO UPDATE SET record_json = excluded.record_json`,
        ).run(taskId, parsed.id, JSON.stringify(parsed))
      })
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
