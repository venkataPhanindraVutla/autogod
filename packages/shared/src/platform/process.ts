import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { currentPlatform, type PlatformInfo } from './info.js'

export interface KillTreeDeps {
  kill?: (pid: number, signal: NodeJS.Signals) => void
  execFile?: (file: string, args: string[], callback: (error: Error | null) => void) => void
}

/**
 * Ends a process and everything it started. Unix: the whole process group (the child must have
 * been spawned `detached` so it leads one), falling back to the single pid. Windows:
 * `taskkill /T /F` until the helper's `proc.kill_tree` exists. Resolves once the request is made.
 */
export async function killTree(
  pid: number,
  info: PlatformInfo = currentPlatform(),
  deps: KillTreeDeps = {},
): Promise<void> {
  if (info.os === 'win32') {
    const run = deps.execFile ?? ((file, args, callback) => void execFile(file, args, { windowsHide: true }, (error) => callback(error)))
    await new Promise<void>((resolve) => {
      // A process that already exited makes taskkill fail; that is the outcome we wanted.
      run('taskkill', ['/T', '/F', '/PID', String(pid)], () => resolve())
    })
    return
  }
  const kill = deps.kill ?? ((target, signal) => process.kill(target, signal))
  try {
    kill(-pid, 'SIGKILL')
  } catch {
    try {
      kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

export interface ProcessGroupDeps {
  readFile?: (file: string) => Promise<string>
  ps?: (pid: number) => Promise<string>
}

/** `/proc/<pid>/stat`: `pid (comm) state ppid pgrp ...`. `comm` may hold spaces and parentheses. */
export function parseProcStatPgid(stat: string): number | undefined {
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 2).split(' ')
  const pgid = Number(fields[2])
  return Number.isInteger(pgid) ? pgid : undefined
}

function psPgid(pid: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('ps', ['-o', 'pgid=', '-p', String(pid)], (error, stdout) => (error ? reject(error) : resolve(stdout)))
  })
}

/** The process group of `pid`: `/proc` on Linux, `ps` on macOS. Rejects on Windows, which has none. */
export async function processGroupOf(
  pid: number,
  info: PlatformInfo = currentPlatform(),
  deps: ProcessGroupDeps = {},
): Promise<number> {
  if (info.os === 'win32') throw new Error('process groups do not exist on Windows')
  let pgid: number | undefined
  if (info.os === 'linux') {
    const read = deps.readFile ?? ((file: string) => readFile(file, 'utf8'))
    pgid = parseProcStatPgid(await read(`/proc/${pid}/stat`))
  } else {
    const raw = await (deps.ps ?? psPgid)(pid)
    pgid = Number(raw.trim())
  }
  if (pgid === undefined || !Number.isInteger(pgid) || pgid <= 1) throw new Error('could not read the process group')
  return pgid
}
