import { mkdir, writeFile, copyFile, rm, readFile, chmod } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '../../../../shared/src/index.js'
import { z } from './zod.js'
import { failedResult, appliedResult } from './result.js'
import type { ToolResult } from '../../../../capability-spec/src/index.js'

const ManifestSchema = z.strictObject({
  version: z.literal(1),
  created: z.array(z.string()),
  replaced: z.array(z.strictObject({ path: z.string(), backup: z.string() })),
})

export interface Journal {
  dir: string
  created: string[]
  replaced: { path: string; backup: string }[]
}

export async function openJournal(parentDir: string): Promise<Journal> {
  const dir = path.join(parentDir, '.omnis-undo', createId('undo'))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return { dir, created: [], replaced: [] }
}

/**
 * Backups hold the previous file bytes. They stay mode 0600 so a journal
 * next to the destination is not a world-readable copy of the old file.
 */
export async function rememberExisting(journal: Journal, filePath: string): Promise<'missing' | 'backed' | 'denied'> {
  try {
    const backup = path.join(journal.dir, 'backups', String(journal.replaced.length))
    await mkdir(path.dirname(backup), { recursive: true, mode: 0o700 })
    await copyFile(filePath, backup)
    await chmod(backup, 0o600)
    journal.replaced.push({ path: filePath, backup })
    return 'backed'
  } catch (error) {
    const code = errno(error)
    if (code === 'ENOENT') return 'missing'
    return 'denied'
  }
}

export function rememberNew(journal: Journal, filePath: string): void {
  journal.created.push(filePath)
}

export async function commitJournal(journal: Journal): Promise<string> {
  const manifestPath = path.join(journal.dir, 'manifest.json')
  const body = JSON.stringify({
    version: 1,
    created: journal.created,
    replaced: journal.replaced,
  })
  await writeFile(manifestPath, body, { mode: 0o600 })
  return manifestPath
}

export async function rollbackJournal(journal: Journal): Promise<boolean> {
  try {
    for (const filePath of journal.created) {
      if (deletable(filePath, journal.dir)) await rm(filePath, { force: true, recursive: true })
    }
    for (const item of journal.replaced) {
      await copyFile(item.backup, item.path)
    }
    await rm(journal.dir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

export async function undoJournal(handle: string): Promise<ToolResult> {
  let parsed: z.infer<typeof ManifestSchema>
  try {
    parsed = ManifestSchema.parse(JSON.parse(await readFile(handle, 'utf8')))
  } catch {
    return failedResult({
      dryRun: false,
      code: 'E_UNSUPPORTED',
      explanation: 'the undo journal is missing or unreadable',
      reason: 'there is no journal to undo',
    })
  }
  const journalDir = path.dirname(handle)
  try {
    for (const filePath of parsed.created) {
      if (deletable(filePath, journalDir)) await rm(filePath, { force: true, recursive: true })
    }
    for (const item of parsed.replaced) {
      await copyFile(item.backup, item.path)
    }
    await rm(journalDir, { recursive: true, force: true })
  } catch {
    return failedResult({
      dryRun: false,
      code: 'E_PARTIAL',
      explanation: 'undo stopped before every file was restored',
      undo: handle,
    })
  }
  return appliedResult({
    dryRun: false,
    before: { undo_handle: handle },
    after: { restored: true },
    undo: null,
    reason: 'the undo itself is not reversible',
  })
}

function deletable(filePath: string, journalDir: string): boolean {
  const resolved = path.resolve(filePath)
  const journal = path.resolve(journalDir)
  if (resolved === journal || resolved.startsWith(journal + path.sep)) return false
  return path.isAbsolute(resolved)
}

function errno(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
