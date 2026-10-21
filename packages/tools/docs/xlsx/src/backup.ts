import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { z } from 'zod'
import { OpError } from './op-error.js'
import { contained, resolveInside } from './paths.js'

const HANDLE = /^undo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const JournalSchema = z
  .object({
    id: z.string().regex(HANDLE),
    path: z.string().min(1),
    existed: z.boolean(),
    backup: z.string().min(1).nullable(),
    version: z.number().int().min(1),
    created_at: z.string(),
    consumed: z.boolean(),
  })
  .strict()
export type Journal = z.infer<typeof JournalSchema>

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === code
}

async function versionFor(dir: string, target: string): Promise<number> {
  let count = 0
  for (const name of await readdir(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const parsed = JournalSchema.parse(JSON.parse(await readFile(path.join(dir, name), 'utf8')) as unknown)
      if (parsed.path === target) count += 1
    } catch {
      // A foreign json file in the backup folder is not ours to count.
    }
  }
  return count + 1
}

/** Every write keeps its own copy, so version N never overwrites version N-1. */
export async function backupBeforeWrite(
  roots: readonly string[],
  backupDir: string,
  target: string,
  existed: boolean,
): Promise<Journal> {
  const dir = await resolveInside(roots, backupDir, 'follow')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const id = createId('undo')
  const backup = existed ? path.join(dir, `${id}.xlsx`) : null
  if (backup) await copyFile(target, backup)
  const journal: Journal = {
    id,
    path: target,
    existed,
    backup,
    version: await versionFor(dir, target),
    created_at: new Date().toISOString(),
    consumed: false,
  }
  // 0600: a workbook copy can hold anything the original held.
  await writeFile(path.join(dir, `${id}.json`), JSON.stringify(journal), { mode: 0o600, flag: 'wx' })
  return journal
}

/** Temp file in the same folder, then rename, so a crash never leaves half a workbook. */
export async function writeAtomic(target: string, data: Buffer): Promise<void> {
  const tmp = `${target}.omnis-${createId('tmp')}`
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

export async function loadJournal(roots: readonly string[], backupDir: string, handle: string): Promise<Journal> {
  if (!HANDLE.test(handle)) throw new OpError('E_UNSUPPORTED', 'the undo handle is not valid')
  const dir = await resolveInside(roots, backupDir, 'follow')
  const file = path.join(dir, `${handle}.json`)
  if (!contained(dir, file)) throw new OpError('E_UNSUPPORTED', 'the undo handle is not valid')
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) throw new OpError('E_UNSUPPORTED', 'no backup exists for that undo handle')
    throw error
  }
  const journal = JournalSchema.parse(JSON.parse(text) as unknown)
  if (journal.consumed) throw new OpError('E_UNSUPPORTED', 'that undo handle was already used')
  return journal
}

export async function restoreJournal(roots: readonly string[], backupDir: string, journal: Journal): Promise<void> {
  const dir = await resolveInside(roots, backupDir, 'follow')
  const target = await resolveInside(roots, journal.path, 'follow')
  if (journal.existed) {
    if (!journal.backup) throw new OpError('E_UNSUPPORTED', 'the backup for that handle is missing')
    const backup = await resolveInside(roots, journal.backup, 'follow')
    await writeAtomic(target, await readFile(backup))
  } else {
    await rm(target, { force: true })
  }
  await writeFile(path.join(dir, `${journal.id}.json`), JSON.stringify({ ...journal, consumed: true }), {
    mode: 0o600,
  })
}
