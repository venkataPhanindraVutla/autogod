import { realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'

/** ADR-0012. Apple's Seatbelt front end; deprecated but shipped through macOS 26. */
export const SANDBOX_EXEC = '/usr/bin/sandbox-exec'

export interface SandboxPlan {
  network: boolean
  /** Folders the command may write under. Null lifts the write limit: the user confirmed an outside-root command. */
  writable: readonly string[] | null
}

/** Per-user build and package caches a test run writes (go, pip, cargo, jest, playwright). Nothing else in home. */
export const USER_CACHE_FOLDERS: readonly string[] = ['~/Library/Caches', '~/.cache']

/** What a result reports, so a failed write or connection is explained. */
export interface SandboxReport {
  network: boolean
  writable: string[] | 'unconfined'
}

/** Terminal devices a PTY shell writes to. */
const DEVICE_RULES = [
  '(literal "/dev/null")',
  '(literal "/dev/zero")',
  '(literal "/dev/tty")',
  '(literal "/dev/ptmx")',
  '(literal "/dev/dtracehelper")',
  '(regex #"^/dev/ttys[0-9]+$")',
  '(subpath "/dev/fd")',
]

/**
 * Network off, loopback and Unix sockets on (dev servers, docker.sock, ssh-agent). The DNS socket is closed
 * so a lookup cannot carry data out. Never `(allow network* (local ip "localhost:*"))`: on macOS 26 it lets
 * every outbound connection through (found while building this; sandbox.test.ts pins it).
 */
const OFFLINE_RULES = [
  '(deny network*)',
  '(allow network-outbound (remote unix-socket))',
  '(deny network-outbound (literal "/private/var/run/mDNSResponder"))',
  '(allow network-outbound (remote ip "localhost:*"))',
  '(allow network-bind network-inbound (local ip "localhost:*"))',
]

function real(folder: string): string {
  const expanded = folder === '~' ? homedir() : folder.startsWith('~/') ? path.join(homedir(), folder.slice(2)) : folder
  try {
    return realpathSync(expanded)
  } catch {
    // A folder that does not exist yet still bounds writes under its resolved path.
    return path.resolve(expanded)
  }
}

/** The per-user temp area: TMPDIR's parent under /var/folders also holds the user's cache dir; anything else stays as is. */
function tempFolders(): string[] {
  const temp = real(tmpdir())
  const user = temp.startsWith('/private/var/folders/') ? path.dirname(temp) : temp
  return [...new Set([user, '/private/tmp'])]
}

function quoted(value: string): string {
  // A profile is code. A path with a quote, a backslash or a control character is refused, not escaped.
  if (/["\\\u0000-\u001f\u007f]/.test(value)) throw new Error('a writable folder has a character the sandbox profile cannot hold')
  return `"${value}"`
}

export function writableFolders(plan: SandboxPlan): string[] | null {
  if (plan.writable === null) return null
  return [...new Set([...plan.writable.map(real), ...tempFolders()])]
}

export function sandboxProfile(plan: SandboxPlan): string {
  // `open` and Apple Events would hand the command to a process outside the sandbox (Terminal, Finder).
  const lines = ['(version 1)', '(allow default)', '(deny lsopen)', '(deny appleevent-send)']
  if (!plan.network) lines.push(...OFFLINE_RULES)
  const folders = writableFolders(plan)
  if (folders) {
    lines.push('(deny file-write*)', `(allow file-write* ${[...folders.map((folder) => `(subpath ${quoted(folder)})`), ...DEVICE_RULES].join(' ')})`)
  }
  return lines.join('\n')
}

export function sandboxReport(plan: SandboxPlan): SandboxReport {
  return { network: plan.network, writable: writableFolders(plan) ?? 'unconfined' }
}
