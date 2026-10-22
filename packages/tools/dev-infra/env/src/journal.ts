import { chmod, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { isErrno } from './paths.js'

export interface JournalEntry {
  abs: string
  absent: boolean
  mode: number | null
  kind: 'file' | 'dir'
}

export interface JournalPlan {
  manager: string
  packages: string[]
  /** winget: where the install went, so undo asks for the same tier. */
  scope?: 'user' | 'machine'
}

interface Manifest {
  entries: JournalEntry[]
  plan: JournalPlan | null
}

const HANDLE = /^[a-z][a-z0-9_-]{0,80}$/

export function handleId(prefix: string, handle: string): string | null {
  const lead = `${prefix}:`
  if (!handle.startsWith(lead)) return null
  const id = handle.slice(lead.length)
  if (!HANDLE.test(id)) return null
  return id
}

export async function openJournal(dir: string, prefix: string): Promise<{ id: string; handle: string; directory: string }> {
  const id = createId(prefix)
  const directory = path.join(dir, id)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  return { id, handle: `${prefix}:${id}`, directory }
}

/** Backups can contain the user's profile, so the journal is mode 0600 and never returned. */
export async function writeSnapshot(directory: string, entries: readonly JournalEntry[], plan: JournalPlan | null, blobs: ReadonlyMap<string, Buffer>): Promise<void> {
  const manifest: Manifest = { entries: [...entries], plan }
  const target = path.join(directory, 'manifest.json')
  await writeFile(target, JSON.stringify(manifest), { mode: 0o600 })
  await chmod(target, 0o600)
  for (const [name, bytes] of blobs) {
    const file = path.join(directory, name)
    await writeFile(file, bytes, { mode: 0o600 })
    await chmod(file, 0o600)
  }
}

export async function readSnapshot(directory: string): Promise<{ entries: JournalEntry[]; plan: JournalPlan | null; blobs: Map<string, Buffer> } | null> {
  let raw: Buffer
  try {
    raw = await readFile(path.join(directory, 'manifest.json'))
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return null
    throw error
  }
  let parsed: Manifest
  try {
    parsed = JSON.parse(raw.toString('utf8')) as Manifest
  } catch {
    return null
  }
  if (!parsed || !Array.isArray(parsed.entries)) return null
  const blobs = new Map<string, Buffer>()
  for (const [index, entry] of parsed.entries.entries()) {
    if (entry.absent) continue
    blobs.set(String(index), await readFile(path.join(directory, String(index))))
  }
  return { entries: parsed.entries, plan: parsed.plan ?? null, blobs }
}

export async function captureFile(abs: string): Promise<{ entry: JournalEntry; bytes: Buffer | null } | 'denied'> {
  try {
    const info = await stat(abs)
    if (!info.isFile() || info.size > 1_048_576) return 'denied'
    const bytes = await readFile(abs)
    return { entry: { abs, absent: false, mode: info.mode & 0o777, kind: 'file' }, bytes }
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { entry: { abs, absent: true, mode: null, kind: 'file' }, bytes: null }
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return 'denied'
    throw error
  }
}

export async function saveCaptures(
  directory: string,
  captures: readonly { entry: JournalEntry; bytes: Buffer | null }[],
  plan: JournalPlan | null,
): Promise<void> {
  const blobs = new Map<string, Buffer>()
  captures.forEach((item, index) => {
    if (item.bytes) blobs.set(String(index), item.bytes)
  })
  await writeSnapshot(directory, captures.map((item) => item.entry), plan, blobs)
}

export async function restoreSnapshot(snapshot: { entries: JournalEntry[]; blobs: Map<string, Buffer> }): Promise<void> {
  for (const [index, entry] of snapshot.entries.entries()) {
    if (entry.absent) {
      await rm(entry.abs, { recursive: entry.kind === 'dir', force: true })
      continue
    }
    const bytes = snapshot.blobs.get(String(index))
    if (!bytes) throw new Error('missing journal blob')
    await mkdir(path.dirname(entry.abs), { recursive: true })
    await writeFile(entry.abs, bytes, { mode: entry.mode ?? 0o600 })
    if (entry.mode !== null) await chmod(entry.abs, entry.mode)
  }
}
