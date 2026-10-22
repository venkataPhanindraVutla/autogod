/**
 * SQLite recipe history. Stores templates (constants and `$param` markers),
 * request examples, contract hashes and status. Never run output, never
 * tainted text, never secrets (parameterize.ts refuses those first).
 */
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { RecipeError } from './errors.js'
import { ParamSchema, TemplateNodeSchema, type RecipeParam, type Template } from './parameterize.js'

export interface Recipe {
  id: string
  name: string
  version: number
  requestExamples: string[]
  template: Template
  params: RecipeParam[]
  /** capability id -> contract hash at recording time. */
  contracts: Record<string, string>
  appVersions: Record<string, string>
  createdAt: string
  status: 'active' | 'stale'
  staleReason: string | null
  staleAt: string | null
}

export interface RecipeStore {
  insert(input: Omit<Recipe, 'id' | 'version' | 'status' | 'staleReason' | 'staleAt'>): Recipe
  get(id: string): Recipe | undefined
  /** Highest version of the name, stale or not. */
  latest(name: string): Recipe | undefined
  history(name: string): Recipe[]
  /** Latest version of every name. */
  latestOfEach(): Recipe[]
  markStale(id: string, reason: string, at: string): void
  close(): void
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS recipe (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  version INTEGER NOT NULL,
  request_examples TEXT NOT NULL,
  template TEXT NOT NULL,
  params TEXT NOT NULL,
  contracts TEXT NOT NULL,
  app_versions TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  stale_reason TEXT,
  stale_at TEXT,
  UNIQUE (name, version)
);
`

const RowSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number().int(),
  request_examples: z.string(),
  template: z.string(),
  params: z.string(),
  contracts: z.string(),
  app_versions: z.string(),
  created_at: z.string(),
  status: z.enum(['active', 'stale']),
  stale_reason: z.string().nullable(),
  stale_at: z.string().nullable(),
})

const TemplateSchema = z.object({ nodes: z.array(TemplateNodeSchema) })
const StringMap = z.record(z.string(), z.string())

function toRecipe(raw: unknown): Recipe {
  const row = RowSchema.safeParse(raw)
  if (!row.success) throw new RecipeError('E_UNSUPPORTED', 'recipe row is unreadable')
  const r = row.data
  try {
    return {
      id: r.id,
      name: r.name,
      version: r.version,
      requestExamples: z.array(z.string()).parse(JSON.parse(r.request_examples)),
      template: TemplateSchema.parse(JSON.parse(r.template)) as Template,
      params: z.array(ParamSchema).parse(JSON.parse(r.params)),
      contracts: StringMap.parse(JSON.parse(r.contracts)),
      appVersions: StringMap.parse(JSON.parse(r.app_versions)),
      createdAt: r.created_at,
      status: r.status,
      staleReason: r.stale_reason,
      staleAt: r.stale_at,
    }
  } catch {
    throw new RecipeError('E_UNSUPPORTED', 'recipe row is unreadable')
  }
}

export function openRecipeStore(dir: string, newId: () => string): RecipeStore {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(path.join(dir, 'recipes.sqlite'))
  db.exec(SCHEMA)
  return {
    insert(input) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const row = db.prepare('SELECT MAX(version) AS v FROM recipe WHERE name = ?').get(input.name) as { v: number | null }
        const version = (row.v ?? 0) + 1
        const id = newId()
        db.prepare(
          'INSERT INTO recipe (id, name, version, request_examples, template, params, contracts, app_versions, created_at, status) VALUES (?,?,?,?,?,?,?,?,?,?)',
        ).run(
          id,
          input.name,
          version,
          JSON.stringify(input.requestExamples),
          JSON.stringify(input.template),
          JSON.stringify(input.params),
          JSON.stringify(input.contracts),
          JSON.stringify(input.appVersions),
          input.createdAt,
          'active',
        )
        db.exec('COMMIT')
        return { ...input, id, version, status: 'active', staleReason: null, staleAt: null }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    get(id) {
      const row = db.prepare('SELECT * FROM recipe WHERE id = ?').get(id)
      return row ? toRecipe(row) : undefined
    },
    latest(name) {
      const row = db.prepare('SELECT * FROM recipe WHERE name = ? ORDER BY version DESC LIMIT 1').get(name)
      return row ? toRecipe(row) : undefined
    },
    history(name) {
      return db.prepare('SELECT * FROM recipe WHERE name = ? ORDER BY version ASC').all(name).map(toRecipe)
    },
    latestOfEach() {
      return db
        .prepare('SELECT r.* FROM recipe r JOIN (SELECT name, MAX(version) v FROM recipe GROUP BY name) m ON r.name = m.name AND r.version = m.v ORDER BY r.name')
        .all()
        .map(toRecipe)
    },
    markStale(id, reason, at) {
      db.prepare("UPDATE recipe SET status = 'stale', stale_reason = ?, stale_at = ? WHERE id = ?").run(reason, at, id)
    },
    close() {
      db.close()
    },
  }
}
