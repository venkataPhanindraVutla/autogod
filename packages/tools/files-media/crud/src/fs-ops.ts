import { execFile } from 'node:child_process'
import { chmod, copyFile, cp, lstat, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'

const UF_HIDDEN = 0x8000

export class PartialApply extends Error {
  readonly toolCode = 'E_PARTIAL' as const

  constructor() {
    super('a batch stopped and could not be fully rolled back')
    this.name = 'PartialApply'
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === code
}

export function isMissing(error: unknown): boolean {
  return isErrno(error, 'ENOENT')
}

export async function readMode(file: string): Promise<number> {
  const stats = await lstat(file)
  return stats.mode & 0o777
}

export function formatMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(4, '0')
}

export function parseMode(text: string): number {
  return Number.parseInt(text, 8)
}

function exec(command: string, args: readonly string[], signal: AbortSignal | undefined): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { signal, timeout: 5_000, encoding: 'utf8' }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export async function readHidden(file: string, signal: AbortSignal | undefined): Promise<boolean | null> {
  if (process.platform !== 'darwin') return null
  const stdout = await exec('stat', ['-f', '%f', file], signal)
  const flags = Number.parseInt(stdout.trim(), 10)
  if (!Number.isFinite(flags)) return null
  return (flags & UF_HIDDEN) !== 0
}

export async function writeHidden(file: string, hidden: boolean, signal: AbortSignal | undefined): Promise<void> {
  if (process.platform !== 'darwin') {
    const error = new Error('hidden flag is not available on this system')
    ;(error as { code?: string }).code = 'ENOTSUP'
    throw error
  }
  await exec('chflags', [hidden ? 'hidden' : 'nohidden', file], signal)
}

/**
 * Two-phase rename so A→B and B→A can swap. Temps stay in the source directory,
 * which has already been confined, so a crash cannot drop a file outside the root.
 */
export async function commitRenames(pairs: readonly { from: string; to: string }[]): Promise<void> {
  const moving = pairs.filter((pair) => pair.from !== pair.to)
  if (moving.length === 0) return
  const stamp = createId('stage')
  const stages = moving.map((pair, index) => ({
    from: pair.from,
    to: pair.to,
    temp: path.join(path.dirname(pair.from), `.${stamp}-${index}`),
    phase: 'pending' as 'pending' | 'temp' | 'final',
  }))
  try {
    for (const stage of stages) {
      await rename(stage.from, stage.temp)
      stage.phase = 'temp'
    }
    for (const stage of stages) {
      await rename(stage.temp, stage.to)
      stage.phase = 'final'
    }
  } catch (error) {
    let rollbackFailed = false
    for (const stage of [...stages].reverse()) {
      try {
        if (stage.phase === 'temp') await rename(stage.temp, stage.from)
        else if (stage.phase === 'final') await rename(stage.to, stage.from)
      } catch {
        rollbackFailed = true
      }
    }
    if (rollbackFailed) throw new PartialApply()
    throw error
  }
}

export async function copyPath(source: string, destination: string): Promise<void> {
  const stats = await lstat(source)
  if (stats.isDirectory()) {
    await cp(source, destination, { recursive: true, errorOnExist: true, force: false, dereference: false })
    return
  }
  await copyFile(source, destination)
}

export async function movePath(source: string, destination: string): Promise<void> {
  await rename(source, destination)
}

export async function removeEmptyDir(dir: string): Promise<void> {
  await rm(dir, { recursive: false, force: false })
}

export async function removeCreated(target: string): Promise<void> {
  await rm(target, { recursive: true, force: false })
}

export async function writeBackup(backup: string, source: string): Promise<void> {
  await copyFile(source, backup, 0)
  await chmod(backup, 0o600)
}

export async function restoreBackup(backup: string, target: string, mode: number): Promise<void> {
  await copyFile(backup, target)
  await chmod(target, mode)
}

export { chmod }
