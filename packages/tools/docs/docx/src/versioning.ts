import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { z } from 'zod'
import { OpError } from './op-error.js'
import { resolveInside } from './paths.js'

const HANDLE = /^undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const VERSIONS_DIR = '.omnis-versions'

const JournalSchema = z
  .object({
    id: z.string().regex(HANDLE),
    path: z.string().min(1),
    /** The copy of what the file held before this write. Null when the write created the file. */
    backup: z.string().min(1).nullable(),
    after_sha256: z.string().regex(/^[0-9a-f]{64}$/),
    consumed: z.boolean(),
  })
  .strict()

type Journal = z.infer<typeof JournalSchema>

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isMissing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === 'ENOENT'
}

export async function exists(file: string): Promise<boolean> {
  try {
    const stats = await lstat(file)
    if (!stats.isFile()) throw new OpError('E_DENIED', 'the path is not a regular file')
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

export async function versionsDirFor(roots: readonly string[], target: string, backupDir: string | undefined): Promise<string> {
  return resolveInside(roots, backupDir ?? path.join(path.dirname(target), VERSIONS_DIR), 'follow')
}

async function atomicWrite(target: string, bytes: Uint8Array): Promise<void> {
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.omnis-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
    await rename(temp, target)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
}

/** Copy `file` into the versions directory under the next free `name.vN.ext`. Never overwrites a version. */
export async function backupInto(versionsDir: string, file: string): Promise<string> {
  await mkdir(versionsDir, { recursive: true, mode: 0o700 })
  const ext = path.extname(file)
  const base = path.basename(file, ext)
  for (let version = 1; version < 100_000; version += 1) {
    const candidate = path.join(versionsDir, `${base}.v${version}${ext}`)
    try {
      await copyFile(file, candidate, constants.COPYFILE_EXCL)
      return candidate
    } catch (error) {
      if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'EEXIST') continue
      throw error
    }
  }
  throw new OpError('E_DENIED', 'too many saved versions')
}

export interface Committed {
  backup: string | null
  handle: string
}

/**
 * Write `bytes` to `target`. An existing file is copied to the versions
 * directory first, so the source is never lost; the journal records what undo
 * needs and what the file must still hold for undo to be safe.
 */
export async function commitWrite(target: string, bytes: Uint8Array, versionsDir: string): Promise<Committed> {
  const had = await exists(target)
  const backup = had ? await backupInto(versionsDir, target) : null
  await mkdir(versionsDir, { recursive: true, mode: 0o700 })
  const handle = createId('undo')
  const journal: Journal = { id: handle, path: target, backup, after_sha256: sha256(bytes), consumed: false }
  await writeFile(path.join(versionsDir, `${handle}.json`), JSON.stringify(journal), { mode: 0o600, flag: 'wx' })
  try {
    await atomicWrite(target, bytes)
  } catch (error) {
    await rm(path.join(versionsDir, `${handle}.json`), { force: true })
    throw error
  }
  return { backup, handle }
}

async function loadJournal(roots: readonly string[], versionsDir: string, handle: string): Promise<Journal> {
  if (!HANDLE.test(handle)) throw new OpError('E_DENIED', 'undo data is not valid')
  let raw: string
  try {
    raw = await readFile(path.join(versionsDir, `${handle}.json`), 'utf8')
  } catch (error) {
    if (isMissing(error)) throw new OpError('E_DENIED', 'undo data is not valid')
    throw error
  }
  const journal = JournalSchema.parse(JSON.parse(raw))
  if (journal.id !== handle) throw new OpError('E_DENIED', 'undo data is not valid')
  // The journal is data on disk: re-confine both paths before acting on them.
  await resolveInside(roots, journal.path, 'follow')
  if (journal.backup) await resolveInside(roots, journal.backup, 'follow')
  return journal
}

export interface UndoPlan {
  path: string
  restores: boolean
}

export async function planUndo(roots: readonly string[], versionsDir: string, handle: string): Promise<UndoPlan> {
  const journal = await loadJournal(roots, versionsDir, handle)
  if (journal.consumed) throw new OpError('E_DENIED', 'undo was already applied')
  return { path: journal.path, restores: journal.backup !== null }
}

export async function applyUndo(roots: readonly string[], versionsDir: string, handle: string): Promise<{ path: string; kept: string }> {
  const journal = await loadJournal(roots, versionsDir, handle)
  if (journal.consumed) throw new OpError('E_DENIED', 'undo was already applied')
  if (!(await exists(journal.path))) throw new OpError('E_DENIED', 'the file is gone, nothing to undo')
  const current = new Uint8Array(await readFile(journal.path))
  if (sha256(current) !== journal.after_sha256) throw new OpError('E_DENIED', 'the file changed after this edit; undo would lose that work')
  // Keep what is being replaced so undo is itself reversible.
  const kept = await backupInto(versionsDir, journal.path)
  if (journal.backup) await atomicWrite(journal.path, new Uint8Array(await readFile(journal.backup)))
  else await rm(journal.path)
  await writeFile(path.join(versionsDir, `${handle}.json`), JSON.stringify({ ...journal, consumed: true }), { mode: 0o600 })
  return { path: journal.path, kept }
}
