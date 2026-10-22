import { execFile } from 'node:child_process'
import { chmod, copyFile, cp, lstat, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { currentPlatform, type PlatformOs } from '@omnis/shared/platform'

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
    execFile(command, args, { signal, timeout: 5_000, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/** Test seams for the hidden flag: the OS to behave as and the command runner. */
export interface HiddenDeps {
  os?: PlatformOs
  exec?: (command: string, args: readonly string[], signal: AbortSignal | undefined) => Promise<string>
}

/**
 * `attrib <file>` prints the attribute letters (A, S, H, R, I...) in a column before the path.
 * Everything from the first drive or UNC path onwards is the path, so a name containing " H " cannot read as a flag.
 */
export function parseAttribHidden(output: string): boolean | null {
  const line = output.split(/\r?\n/).find((entry) => entry.trim() !== '')
  if (line === undefined) return null
  const start = line.search(/[A-Za-z]:[\\/]|\\\\/)
  if (start < 0) return null
  const letters = line.slice(0, start).trim().split(/\s+/).filter((token) => token !== '')
  // Adjacent attributes share a column group (`SH`), so a token can hold several letters.
  if (letters.some((token) => !/^[A-Z]+$/.test(token))) return null
  return letters.some((token) => token.includes('H'))
}

export async function readHidden(file: string, signal: AbortSignal | undefined, deps: HiddenDeps = {}): Promise<boolean | null> {
  const os = deps.os ?? currentPlatform().os
  const run = deps.exec ?? exec
  if (os === 'win32') return parseAttribHidden(await run('attrib', [file], signal))
  if (os === 'linux') return path.basename(file).startsWith('.')
  if (os !== 'darwin') return null
  const stdout = await run('stat', ['-f', '%f', file], signal)
  const flags = Number.parseInt(stdout.trim(), 10)
  if (!Number.isFinite(flags)) return null
  return (flags & UF_HIDDEN) !== 0
}

/**
 * Sets the hidden flag and returns the path the file has afterwards. macOS flips `UF_HIDDEN` in
 * place. Linux has no flag: hidden means a leading dot, so the file is renamed, and refuses to
 * replace a file that already has the target name.
 */
export async function writeHidden(file: string, hidden: boolean, signal: AbortSignal | undefined, deps: HiddenDeps = {}): Promise<string> {
  const os = deps.os ?? currentPlatform().os
  const run = deps.exec ?? exec
  // Windows keeps a hidden flag in the file attributes: `attrib` flips it in place, like chflags on macOS.
  if (os === 'win32') {
    await run('attrib', [hidden ? '+h' : '-h', file], signal)
    return file
  }
  if (os === 'linux') {
    const base = path.basename(file)
    if (base.startsWith('.') === hidden) return file
    const target = path.join(path.dirname(file), hidden ? `.${base}` : base.slice(1))
    if (path.basename(target) === '') {
      const error = new Error('hidden flag cannot name this file')
      ;(error as { code?: string }).code = 'ENOTSUP'
      throw error
    }
    try {
      await lstat(target)
      const error = new Error('a file with the target name exists')
      ;(error as { code?: string }).code = 'EEXIST'
      throw error
    } catch (error) {
      if (!isMissing(error)) throw error
    }
    await rename(file, target)
    return target
  }
  if (os !== 'darwin') {
    const error = new Error('hidden flag is not available on this system')
    ;(error as { code?: string }).code = 'ENOTSUP'
    throw error
  }
  await run('chflags', [hidden ? 'hidden' : 'nohidden', file], signal)
  return file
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
