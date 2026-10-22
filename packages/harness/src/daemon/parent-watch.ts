/**
 * The daemon exits with its host. When the shell dies without stopping its supervisor (Ctrl+C on `tauri dev`),
 * the daemon is a process-group leader of its own and would otherwise run on, with its tool servers.
 * Watching is opt-in through OMNIS_PARENT_PID: tests and manual runs have no parent to follow.
 */

/** `kill(pid, 0)` sends nothing. ESRCH means gone; EPERM means it exists but belongs to someone else. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function parsePid(value: string | undefined): number | undefined {
  const pid = Number(value)
  return value && Number.isInteger(pid) && pid > 1 ? pid : undefined
}

export interface ParentWatchOptions {
  parentPid: number
  onGone: () => void
  intervalMs?: number
  /** Injected in tests. */
  isAlive?: (pid: number) => boolean
  /** Injected in tests. Re-parenting to init (ppid 1) also means the host is gone, on Unix. */
  ppid?: () => number
  platform?: NodeJS.Platform
}

/** Returns a stop function. The timer is unref'd, so it never keeps the process alive. `onGone` fires once. */
export function watchParent(options: ParentWatchOptions): () => void {
  const isAlive = options.isAlive ?? pidAlive
  const ppid = options.ppid ?? (() => process.ppid)
  const unix = (options.platform ?? process.platform) !== 'win32'
  const timer = setInterval(() => {
    if (isAlive(options.parentPid) && !(unix && ppid() === 1)) return
    clearInterval(timer)
    options.onGone()
  }, options.intervalMs ?? 1000)
  timer.unref()
  return () => clearInterval(timer)
}
