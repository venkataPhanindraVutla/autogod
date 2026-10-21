import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { LauncherError } from './errors.js'

export interface RuntimeDir {
  dir: string
  /** The one input-lock path: watchdog `--lock` and gui-automation `lockPath`. */
  lockPath: string
  /** The one heartbeat path: watchdog `--heartbeat`. */
  heartbeatPath: string
}

/**
 * Matches gui-automation's DEFAULT_INPUT_LOCK_PATH (`<tmpdir>/omnis/input.lock`).
 * os.tmpdir() is per-user on macOS, so another user cannot pre-create it, but
 * the owner and mode are still checked: a pre-created or symlinked directory
 * would let someone else hold or release the lock.
 */
export function ensureRuntimeDir(options: { baseDir?: string } = {}): RuntimeDir {
  const dir = path.join(options.baseDir ?? tmpdir(), 'omnis')
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    throw new LauncherError('E_RUNTIME_DIR', 'the per-user runtime directory could not be created')
  }
  const refuse = (why: string): never => {
    throw new LauncherError('E_RUNTIME_DIR', `the per-user runtime directory ${why}`)
  }
  // lstat, not stat: a symlink in the temp dir is someone else's redirect.
  let info = lstatSync(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) refuse('is not a plain directory')
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    refuse('is owned by another user')
  }
  if ((info.mode & 0o077) !== 0) {
    // Ours but loose (an old umask): tighten, then trust only what we re-read.
    chmodSync(dir, 0o700)
    info = lstatSync(dir)
    if ((info.mode & 0o077) !== 0) refuse('is accessible to group or others')
  }
  return { dir, lockPath: path.join(dir, 'input.lock'), heartbeatPath: path.join(dir, 'heartbeat') }
}

/** Argument vector for apps/watchdog. The lock and heartbeat come from the same RuntimeDir the tools get. */
export function watchdogArgs(options: {
  pgid: number
  runtime: RuntimeDir
  timeoutMs?: number
}): string[] {
  return [
    '--pgid',
    String(options.pgid),
    '--heartbeat',
    options.runtime.heartbeatPath,
    '--lock',
    options.runtime.lockPath,
    ...(options.timeoutMs !== undefined ? ['--timeout-ms', String(options.timeoutMs)] : []),
  ]
}
