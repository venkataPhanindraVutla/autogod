import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { z } from 'zod'
import { insideRoot, isTrashPath, TRASH_DIR } from './confine.js'

const manifestSchema = z.object({
  entries: z.array(z.object({ rel: z.string().min(1) })),
})

const HANDLE = /^trash_[0-9a-f-]{36}$/

export interface TrashedFile {
  rel: string
  bytes: number
}

/**
 * The journal lives under the granted root. The handle is a generated id,
 * never a path taken from the caller, so undo cannot be pointed outside.
 */
export function journalDir(root: string, handle: string): string | null {
  if (!HANDLE.test(handle)) return null
  const dir = path.join(root, TRASH_DIR, handle)
  return insideRoot(root, dir)
}

export async function openJournal(root: string): Promise<string> {
  const handle = createId('trash')
  const dir = journalDir(root, handle)
  if (!dir) throw Object.assign(new Error('journal'), { code: 'EACCES' })
  await mkdir(dir, { recursive: true })
  return handle
}

export async function relocate(root: string, handle: string, file: { abs: string; rel: string }): Promise<void> {
  const dir = journalDir(root, handle)
  if (!dir || isTrashPath(file.rel)) throw Object.assign(new Error('journal'), { code: 'EACCES' })
  const dest = path.join(dir, file.rel)
  if (!insideRoot(root, dest) || !insideRoot(root, file.abs)) {
    throw Object.assign(new Error('journal'), { code: 'EACCES' })
  }
  await mkdir(path.dirname(dest), { recursive: true })
  await rename(file.abs, dest)
}

export async function discardJournal(root: string, handle: string): Promise<void> {
  const dir = journalDir(root, handle)
  if (!dir) return
  await rm(dir, { recursive: true, force: true })
}

export async function sealJournal(root: string, handle: string, rels: readonly string[]): Promise<void> {
  const dir = journalDir(root, handle)
  if (!dir) throw Object.assign(new Error('journal'), { code: 'EACCES' })
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ entries: rels.map((rel) => ({ rel })) }), 'utf8')
}

export async function readJournal(root: string, handle: string): Promise<{ dir: string; entries: { rel: string }[] } | null> {
  const dir = journalDir(root, handle)
  if (!dir) return null
  let raw: string
  try {
    raw = await readFile(path.join(dir, 'manifest.json'), 'utf8')
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? (error as { code?: unknown }).code : undefined
    if (code === 'ENOENT') return null
    throw error
  }
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  const parsed = manifestSchema.safeParse(parsedJson)
  if (!parsed.success) return null
  for (const entry of parsed.data.entries) {
    if (path.isAbsolute(entry.rel) || entry.rel.split(/[/\\]/).includes('..') || isTrashPath(entry.rel)) return null
  }
  return { dir, entries: parsed.data.entries }
}

export async function restoreJournal(root: string, handle: string): Promise<string[]> {
  const journal = await readJournal(root, handle)
  if (!journal) throw Object.assign(new Error('journal'), { code: 'ENOENT' })
  for (const entry of journal.entries) {
    const to = path.join(root, entry.rel)
    if (!insideRoot(root, to)) throw Object.assign(new Error('journal'), { code: 'EACCES' })
    try {
      await lstat(to)
      throw Object.assign(new Error('journal'), { code: 'EEXIST' })
    } catch (error) {
      const code = typeof error === 'object' && error && 'code' in error ? (error as { code?: unknown }).code : undefined
      if (code !== 'ENOENT') throw error
    }
  }
  const restored: string[] = []
  for (const entry of journal.entries) {
    const from = path.join(journal.dir, entry.rel)
    const to = path.join(root, entry.rel)
    if (!insideRoot(root, from) || !insideRoot(root, to)) {
      throw Object.assign(new Error('journal'), { code: 'EACCES' })
    }
    await mkdir(path.dirname(to), { recursive: true })
    await rename(from, to)
    restored.push(entry.rel)
  }
  await rm(journal.dir, { recursive: true, force: true })
  return restored
}
