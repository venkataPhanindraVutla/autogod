import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId, z } from './deps.js'
import { contained, resolveInside } from './paths.js'

const HANDLE = /^undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const FileSchema = z
  .object({
    path: z.string().min(1),
    existed: z.boolean(),
    mode: z.number().int().nullable(),
    backup: z.string().nullable(),
  })
  .strict()

const JournalSchema = z
  .object({
    id: z.string().regex(HANDLE),
    kind: z.enum(['search', 'refactor', 'codex']),
    consumed: z.boolean(),
    files: z.array(FileSchema),
  })
  .strict()

export type JournalKind = 'search' | 'refactor' | 'codex'
export type JournalFile = z.infer<typeof FileSchema>
export type Journal = z.infer<typeof JournalSchema>

export function newHandle(): string {
  return createId('undo')
}

export async function saveJournal(journalDir: string, journal: Journal, roots: readonly string[]): Promise<void> {
  const dir = await resolveInside(roots, journalDir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `${journal.id}.json`)
  if (!contained(dir, file)) throw new Error('invalid-handle')
  // 0600: the backup is the previous file bytes, which may be a secret.
  await writeFile(file, JSON.stringify(journal), { mode: 0o600, flag: 'wx' })
}

export async function loadJournal(journalDir: string, handle: string, roots: readonly string[]): Promise<Journal> {
  if (!HANDLE.test(handle)) throw new Error('invalid-handle')
  const dir = await resolveInside(roots, journalDir)
  const file = path.join(dir, `${handle}.json`)
  if (!contained(dir, file)) throw new Error('invalid-handle')
  const confined = await resolveInside(roots, file)
  const text = await readFile(confined, 'utf8')
  return JournalSchema.parse(JSON.parse(text) as unknown)
}

export async function markConsumed(journalDir: string, journal: Journal, roots: readonly string[]): Promise<void> {
  const dir = await resolveInside(roots, journalDir)
  const file = await resolveInside(roots, path.join(dir, `${journal.id}.json`))
  await writeFile(file, JSON.stringify({ ...journal, consumed: true }), { mode: 0o600 })
}
