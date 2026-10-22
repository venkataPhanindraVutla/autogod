import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { z } from 'zod'
import { chmod, commitRenames, removeCreated, removeEmptyDir, restoreBackup, writeHidden, type HiddenDeps } from './fs-ops.js'
import { contained, resolveInside } from './paths.js'

const HANDLE = /^undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const ItemSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('rename'), from: z.string().min(1), to: z.string().min(1) }).strict(),
  z.object({ op: z.literal('trash'), original: z.string().min(1), trashed: z.string().min(1) }).strict(),
  z
    .object({
      op: z.literal('write'),
      path: z.string().min(1),
      existed: z.boolean(),
      backup: z.string().min(1).nullable(),
      mode: z.number().int().nullable(),
    })
    .strict(),
  z.object({ op: z.literal('mkdir'), path: z.string().min(1) }).strict(),
  z.object({ op: z.literal('create'), path: z.string().min(1) }).strict(),
  z.object({ op: z.literal('move'), from: z.string().min(1), to: z.string().min(1) }).strict(),
  z
    .object({
      op: z.literal('mode'),
      path: z.string().min(1),
      mode: z.number().int(),
      hidden: z.boolean().nullable(),
    })
    .strict(),
])

const JournalSchema = z
  .object({
    id: z.string().regex(HANDLE),
    kind: z.enum(['rename_batch', 'crud', 'permissions']),
    consumed: z.boolean(),
    items: z.array(ItemSchema).min(1),
  })
  .strict()

export type Journal = z.infer<typeof JournalSchema>
export type JournalKind = Journal['kind']
export type JournalItem = Journal['items'][number]

export function newHandle(): string {
  return createId('undo')
}

export async function saveJournal(journalDir: string, journal: Journal): Promise<void> {
  await mkdir(journalDir, { recursive: true, mode: 0o700 })
  const file = path.join(journalDir, `${journal.id}.json`)
  // 0600: a sibling backup of an overwritten file can hold a secret.
  await writeFile(file, JSON.stringify(journal), { mode: 0o600, flag: 'wx' })
}

export async function loadJournal(journalDir: string, handle: string, roots: readonly string[]): Promise<Journal> {
  if (!HANDLE.test(handle)) {
    throw new Error('invalid-handle')
  }
  const file = path.join(journalDir, `${handle}.json`)
  if (!contained(journalDir, file)) throw new Error('invalid-handle')
  const confined = await resolveInside(roots, file, 'follow')
  const text = await readFile(confined, 'utf8')
  return JournalSchema.parse(JSON.parse(text) as unknown)
}

export async function markConsumed(journalDir: string, journal: Journal, roots: readonly string[]): Promise<void> {
  const file = await resolveInside(roots, path.join(journalDir, `${journal.id}.json`), 'follow')
  await writeFile(file, JSON.stringify({ ...journal, consumed: true }), { mode: 0o600 })
}

export function backupPath(journalDir: string, handle: string): string {
  return path.join(journalDir, `${handle}.bin`)
}

async function confineItemPath(roots: readonly string[], candidate: string, mode: 'entry' | 'follow'): Promise<string> {
  return resolveInside(roots, candidate, mode)
}

async function overwriteJournal(journalDir: string, journal: Journal, roots: readonly string[]): Promise<void> {
  const file = await resolveInside(roots, path.join(journalDir, `${journal.id}.json`), 'follow')
  await writeFile(file, JSON.stringify(journal), { mode: 0o600 })
}

export async function restoreJournal(
  journalDir: string,
  journal: Journal,
  roots: readonly string[],
  signal: AbortSignal | undefined,
  hidden?: HiddenDeps,
): Promise<void> {
  if (signal?.aborted) {
    const error = new Error('aborted')
    ;(error as { code?: string }).code = 'ABORT_ERR'
    throw error
  }
  const pending = [...journal.items]
  while (pending.length > 0) {
    const item = pending[pending.length - 1]!
    if (item.op === 'rename' || item.op === 'move') {
      const from = await confineItemPath(roots, item.to, 'entry')
      const to = await confineItemPath(roots, item.from, 'entry')
      await commitRenames([{ from, to }])
    } else if (item.op === 'trash') {
      const from = await confineItemPath(roots, item.trashed, 'entry')
      const to = await confineItemPath(roots, item.original, 'entry')
      await commitRenames([{ from, to }])
    } else if (item.op === 'write') {
      const target = await confineItemPath(roots, item.path, 'follow')
      if (!item.existed) {
        await removeCreated(target)
      } else if (item.backup && item.mode !== null) {
        const backup = await confineItemPath(roots, item.backup, 'follow')
        await restoreBackup(backup, target, item.mode)
      } else {
        throw new Error('undo-missing')
      }
    } else if (item.op === 'mkdir') {
      const dir = await confineItemPath(roots, item.path, 'entry')
      await removeEmptyDir(dir)
    } else if (item.op === 'create') {
      const created = await confineItemPath(roots, item.path, 'entry')
      await removeCreated(created)
    } else if (item.op === 'mode') {
      const target = await confineItemPath(roots, item.path, 'follow')
      await chmod(target, item.mode)
      if (item.hidden !== null) await writeHidden(target, item.hidden, signal, hidden)
    }
    pending.pop()
    if (pending.length === 0) await markConsumed(journalDir, journal, roots)
    else await overwriteJournal(journalDir, { ...journal, items: pending, consumed: false }, roots)
  }
}
