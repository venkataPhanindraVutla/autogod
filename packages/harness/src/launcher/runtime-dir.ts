import path from 'node:path'
import { currentPlatform, ensureOwnerOnlyDir, runtimeDir, RuntimeDirError, type PlatformInfo } from '@omnis/shared/platform'
import { LauncherError } from './errors.js'

export interface RuntimeDir {
  dir: string
  /** The one input-lock path: watchdog `--lock` and gui-automation `lockPath`. */
  lockPath: string
  /** The one heartbeat path: watchdog `--heartbeat`. */
  heartbeatPath: string
}

/**
 * The per-user runtime directory (ADR-0010 §2): `runtimeDir()` in the platform layer, which creates it
 * with mode 0700 and refuses a symlink or a directory owned by someone else. It matches gui-automation's
 * DEFAULT_INPUT_LOCK_PATH (`<runtime>/input.lock`). `baseDir` is for tests: `<baseDir>/omnis`.
 */
export function ensureRuntimeDir(options: { baseDir?: string; platform?: PlatformInfo } = {}): RuntimeDir {
  const platform = options.platform ?? currentPlatform()
  let dir: string
  try {
    dir = options.baseDir !== undefined ? ensureOwnerOnlyDir(path.join(options.baseDir, 'omnis'), platform) : runtimeDir(platform)
  } catch (error) {
    if (error instanceof RuntimeDirError) throw new LauncherError('E_RUNTIME_DIR', error.message)
    throw error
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
