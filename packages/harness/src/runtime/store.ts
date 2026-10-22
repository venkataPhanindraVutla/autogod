/**
 * The runtime's own task table. The executor checkpoint keeps node outcomes
 * but, by design, not arguments, so a restart needs the graph, the approvals
 * given so far and the open question from here. The graph holds `{{cred:..}}`
 * references and paths, never secrets (AGENTS.md rule 5); the request text is
 * redacted before it is stored.
 */
import { DatabaseSync } from 'node:sqlite'
import { redact } from '@omnis/shared'
import { z } from 'zod'
import { ApprovalSchema, parseGraph, type Approval, type TaskGraph } from '../executor/index.js'
import { PendingConfirmationSchema, TaskSourceSchema, TaskStateSchema, TERMINAL_TASK_STATES, type PendingConfirmationView, type TaskSource, type TaskState } from '../ipc/index.js'

export interface Clarification {
  question: string
  answer: string
}

export interface TaskRecord {
  taskId: string
  source: TaskSource
  text: string
  state: TaskState
  question: string | null
  clarifications: Clarification[]
  graph: TaskGraph | null
  planPath: 'recipe' | 'direct' | 'specialists' | null
  /**
   * The recipe this task replays. Set at submit for a run-by-id (name and version still null until it
   * resolves) and when the planner's recipe match fires, so a failure after a restart still marks it stale.
   */
  recipe: { id: string; name: string | null; version: number | null } | null
  approvals: Approval[]
  pending: PendingConfirmationView[]
  /** Nodes the user resumed after a human wait; kept until the node has moved on. */
  resumed: string[]
  reason: string | null
  /** Re-plans so far; a run that re-planned cannot be saved as a recipe. */
  replans: number
  createdAt: string
  updatedAt: string
}

export type TaskPatch = Partial<Omit<TaskRecord, 'taskId' | 'source' | 'text' | 'createdAt'>>

export interface TaskStore {
  create(input: { taskId: string; source: TaskSource; text: string; now: string }): TaskRecord
  get(taskId: string): TaskRecord | undefined
  update(taskId: string, patch: TaskPatch, now: string): TaskRecord
  /** Newest first. */
  list(limit: number): TaskRecord[]
  unfinished(): TaskRecord[]
  close(): void
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runtime_task (
  task_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  question TEXT,
  clarifications_json TEXT NOT NULL,
  graph_json TEXT,
  plan_path TEXT,
  approvals_json TEXT NOT NULL,
  pending_json TEXT NOT NULL,
  resumed_json TEXT NOT NULL,
  reason TEXT,
  replans INTEGER NOT NULL DEFAULT 0,
  recipe_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

const ClarificationsSchema = z.array(z.object({ question: z.string(), answer: z.string() }))
const RecipeRefSchema = z.object({ id: z.string().min(1).max(200), name: z.string().nullable(), version: z.number().int().nullable() })
const PlanPathSchema = z.enum(['recipe', 'direct', 'specialists'])

function parseJson(text: unknown): unknown {
  try {
    return JSON.parse(String(text))
  } catch {
    throw new Error('task row is unreadable')
  }
}

function toRecord(row: Record<string, unknown>): TaskRecord {
  const state = TaskStateSchema.parse(row.state)
  const graph = row.graph_json === null ? null : parseGraph(parseJson(row.graph_json))
  return {
    taskId: String(row.task_id),
    source: TaskSourceSchema.parse(row.source),
    text: String(row.text),
    state,
    question: row.question === null ? null : String(row.question),
    clarifications: ClarificationsSchema.parse(parseJson(row.clarifications_json)),
    graph,
    planPath: row.plan_path === null ? null : PlanPathSchema.parse(row.plan_path),
    approvals: z.array(ApprovalSchema).parse(parseJson(row.approvals_json)),
    pending: z.array(PendingConfirmationSchema).parse(parseJson(row.pending_json)),
    resumed: z.array(z.string()).parse(parseJson(row.resumed_json)),
    reason: row.reason === null ? null : String(row.reason),
    recipe: row.recipe_json === null || row.recipe_json === undefined ? null : RecipeRefSchema.parse(parseJson(row.recipe_json)),
    replans: Number(row.replans),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export function openTaskStore(dbPath: string): TaskStore {
  const db = new DatabaseSync(dbPath)
  db.exec(SCHEMA)
  // Task tables written before T-023a have no recipe column.
  const columns = db.prepare('PRAGMA table_info(runtime_task)').all() as Array<{ name: string }>
  if (!columns.some((column) => column.name === 'recipe_json')) db.exec('ALTER TABLE runtime_task ADD COLUMN recipe_json TEXT')
  let closed = false

  const get = (taskId: string): TaskRecord | undefined => {
    const row = db.prepare('SELECT * FROM runtime_task WHERE task_id = ?').get(taskId) as Record<string, unknown> | undefined
    return row ? toRecord(row) : undefined
  }

  return {
    create(input) {
      const safe = redact(input.text)
      db.prepare(
        `INSERT INTO runtime_task (task_id, source, text, state, question, clarifications_json, graph_json, plan_path,
           approvals_json, pending_json, resumed_json, reason, replans, created_at, updated_at)
         VALUES (?, ?, ?, 'planning', NULL, '[]', NULL, NULL, '[]', '[]', '[]', NULL, 0, ?, ?)`,
      ).run(input.taskId, input.source, typeof safe === 'string' ? safe : '', input.now, input.now)
      const created = get(input.taskId)
      if (!created) throw new Error('task row was not written')
      return created
    },
    get,
    update(taskId, patch, now) {
      const current = get(taskId)
      if (!current) throw new Error('unknown task')
      const next: TaskRecord = { ...current, ...patch, updatedAt: now }
      db.prepare(
        `UPDATE runtime_task SET state = ?, question = ?, clarifications_json = ?, graph_json = ?, plan_path = ?,
           approvals_json = ?, pending_json = ?, resumed_json = ?, reason = ?, replans = ?, recipe_json = ?, updated_at = ? WHERE task_id = ?`,
      ).run(
        next.state,
        next.question,
        JSON.stringify(next.clarifications),
        next.graph === null ? null : JSON.stringify(next.graph),
        next.planPath,
        JSON.stringify(next.approvals),
        JSON.stringify(next.pending),
        JSON.stringify(next.resumed),
        next.reason,
        next.replans,
        next.recipe === null ? null : JSON.stringify(next.recipe),
        next.updatedAt,
        taskId,
      )
      return next
    },
    list(limit) {
      const rows = db.prepare('SELECT * FROM runtime_task ORDER BY rowid DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>
      return rows.map(toRecord)
    },
    unfinished() {
      const placeholders = TERMINAL_TASK_STATES.map(() => '?').join(', ')
      const rows = db
        .prepare(`SELECT * FROM runtime_task WHERE state NOT IN (${placeholders}) ORDER BY rowid ASC`)
        .all(...TERMINAL_TASK_STATES) as Array<Record<string, unknown>>
      return rows.map(toRecord)
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
