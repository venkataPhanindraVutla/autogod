import { mkdir, lstat, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '../../../../shared/src/index.js'
import type { ToolResultBody } from '../../../../shared/src/index.js'
import { inside } from './policy.js'
import type { CommandRequest, CommandRunner } from './runner.js'
import { shQuote } from './runner.js'
import { NO_MARKER, failed, applied, type PublicBefore } from './result.js'

interface RestoreFile {
  path: string
  body: string
}

type Recorded =
  | { kind: 'remove'; dir: string; roots: string[] }
  | { kind: 'reset'; repo: string; sha: string; roots: string[]; request: CommandRequest }
  | { kind: 'unstage'; repo: string; paths: string[]; roots: string[]; request: CommandRequest }
  | { kind: 'branch'; repo: string; name: string; previous: string; roots: string[]; request: CommandRequest }
  | { kind: 'files'; repo: string; files: RestoreFile[]; roots: string[]; request: CommandRequest }

const records = new Map<string, Recorded>()

export function remember(record: Recorded, handle = createId('git')): string {
  records.set(handle, record)
  return handle
}

function requestOf(record: Recorded, signal?: AbortSignal): CommandRequest {
  if (record.kind === 'remove') {
    return { timeoutMs: 30_000, roots: record.roots, signal }
  }
  return { ...record.request, signal }
}

async function isRealDir(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir)
    return st.isDirectory() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

/**
 * Removes a directory only when this call created it and the marker inside
 * `.git` still matches the handle. A swapped symlink is left alone.
 */
async function removeCreated(handle: string, dir: string, roots: readonly string[]): Promise<boolean> {
  const resolved = path.resolve(dir)
  if (resolved === path.parse(resolved).root) return false
  if (!inside(resolved, roots)) return false
  if (!(await isRealDir(resolved))) return false
  const gitDir = path.join(resolved, '.git')
  if (!(await isRealDir(gitDir))) return false
  const marker = path.join(gitDir, 'omnis-created')
  let markerStat: Awaited<ReturnType<typeof lstat>>
  try {
    markerStat = await lstat(marker)
  } catch {
    return false
  }
  if (!markerStat.isFile() || markerStat.isSymbolicLink()) return false
  const text = await readFile(marker, 'utf8')
  if (text.trim() !== handle) return false
  try {
    await rm(resolved, { recursive: true, force: false })
  } catch {
    return false
  }
  return true
}

export async function markCreated(dir: string, handle: string): Promise<boolean> {
  const gitDir = path.join(dir, '.git')
  if (!(await isRealDir(gitDir))) return false
  const marker = path.join(gitDir, 'omnis-created')
  try {
    const existing = await lstat(marker)
    if (existing.isSymbolicLink()) return false
  } catch {
    // The marker is ours to create.
  }
  await writeFile(marker, handle, { encoding: 'utf8', mode: 0o600, flag: 'w' })
  return true
}

export async function undoGit(handle: string, deps: { runner: CommandRunner; signal?: AbortSignal }): Promise<ToolResultBody> {
  const before: PublicBefore = { action: 'undo', tier: 1, escalations: [] }
  const record = records.get(handle)
  if (!record) return failed(false, 'E_UNSUPPORTED', NO_MARKER, before, NO_MARKER)
  const request = requestOf(record, deps.signal)
  if (record.kind === 'remove') {
    const removed = await removeCreated(handle, record.dir, record.roots)
    if (!removed) return failed(false, 'E_UNSUPPORTED', NO_MARKER, before, NO_MARKER)
    records.delete(handle)
    return applied(before, { removed: true }, null, 'the created repository was removed')
  }
  if (record.kind === 'reset') {
    const ran = await deps.runner.run(`git reset --keep ${shQuote(record.sha)}`, record.repo, request)
    if (ran.exitCode !== 0) return failed(false, 'E_DENIED', 'git rejected the command', before)
    records.delete(handle)
    return applied(before, { reset: true }, null, 'the reset already restored the previous ref')
  }
  if (record.kind === 'unstage') {
    const ran = await deps.runner.run(`git restore --staged -- ${record.paths.map(shQuote).join(' ')}`, record.repo, request)
    if (ran.exitCode !== 0) return failed(false, 'E_DENIED', 'git rejected the command', before)
    records.delete(handle)
    return applied(before, { unstaged: true }, null, 'the paths are already unstaged')
  }
  if (record.kind === 'branch') {
    const checkout = await deps.runner.run(`git checkout ${shQuote(record.previous)}`, record.repo, request)
    if (checkout.exitCode !== 0) return failed(false, 'E_DENIED', 'git rejected the command', before)
    const removed = await deps.runner.run(`git branch -d ${shQuote(record.name)}`, record.repo, request)
    if (removed.exitCode !== 0) return failed(false, 'E_DENIED', 'git rejected the command', before)
    records.delete(handle)
    return applied(before, { deleted_branch: true }, null, 'the branch was already deleted')
  }
  try {
    for (const file of record.files) {
      if (!inside(file.path, record.roots)) return failed(false, 'E_DENIED', 'confirmation is required for path_outside_root', before)
      const st = await lstat(file.path)
      if (st.isSymbolicLink() || !st.isFile()) return failed(false, 'E_UNSUPPORTED', 'refusing to follow a symlink', before)
      await mkdir(path.dirname(file.path), { recursive: true })
      await writeFile(file.path, file.body, { encoding: 'utf8' })
    }
  } catch {
    return failed(false, 'E_UNSUPPORTED', 'the file could not be read', before)
  }
  records.delete(handle)
  return applied(before, { restored: record.files.length }, null, 'the previous file bytes were already restored')
}

export async function ensureGitDir(repo: string): Promise<boolean> {
  return isRealDir(path.join(repo, '.git'))
}
