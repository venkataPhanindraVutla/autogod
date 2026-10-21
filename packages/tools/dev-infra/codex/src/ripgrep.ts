import { spawn } from 'node:child_process'

/**
 * `-e` keeps a pattern that starts with `-` from being read as a flag.
 * `.` is the search root passed as cwd. No shell is involved, so a pattern
 * that contains `*` is not a shell glob.
 */
export function rgArgs(pattern: string): string[] {
  return ['--json', '-n', '-e', pattern, '.']
}

export interface RgSpan {
  path: string
  start: number
  end: number
}

interface RgEvent {
  type?: unknown
  data?: {
    path?: { text?: unknown }
    absolute_offset?: unknown
    submatches?: unknown
  }
}

interface RgSubmatch {
  start?: unknown
  end?: unknown
}

/** Drops line text and match text. Callers only see byte ranges. */
export function parseRipgrep(stdout: string): RgSpan[] {
  const spans: RgSpan[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let event: RgEvent
    try {
      event = JSON.parse(trimmed) as RgEvent
    } catch {
      continue
    }
    if (event.type !== 'match') continue
    const filePath = event.data?.path?.text
    const origin = event.data?.absolute_offset
    if (typeof filePath !== 'string' || typeof origin !== 'number' || !Array.isArray(event.data?.submatches)) continue
    for (const item of event.data.submatches) {
      const sub = item as RgSubmatch
      if (typeof sub.start !== 'number' || typeof sub.end !== 'number') continue
      if (sub.end < sub.start) continue
      spans.push({ path: filePath, start: origin + sub.start, end: origin + sub.end })
    }
  }
  return spans
}

export interface RgRunner {
  search(input: {
    cwd: string
    pattern: string
    signal: AbortSignal | undefined
  }): Promise<
    | { ok: true; stdout: string }
    | { ok: false; code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT'; explanation: string }
  >
}

const MAX_STDOUT = 8_000_000

function looksDenied(stderr: string): boolean {
  return /operation not permitted|permission denied/i.test(stderr)
}

export function spawnRg(): RgRunner {
  return {
    search({ cwd, pattern, signal }) {
      return new Promise((resolve) => {
        const child = spawn('rg', rgArgs(pattern), {
          cwd,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
        let stdout = ''
        let stderr = ''
        let settled = false
        let timedOut = false
        const finish = (
          result:
            | { ok: true; stdout: string }
            | { ok: false; code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT'; explanation: string },
        ): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          signal?.removeEventListener('abort', onAbort)
          resolve(result)
        }
        const stop = (): void => {
          child.kill('SIGKILL')
        }
        const onAbort = (): void => {
          timedOut = true
          stop()
        }
        const timer = setTimeout(() => {
          timedOut = true
          stop()
        }, 10_000)
        signal?.addEventListener('abort', onAbort, { once: true })
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length > MAX_STDOUT) return
          stdout += chunk.toString('utf8')
          if (stdout.length > MAX_STDOUT) stop()
        })
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length > 65_536) return
          stderr += chunk.toString('utf8')
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') finish({ ok: false, code: 'E_UNSUPPORTED', explanation: 'ripgrep is not installed' })
          else finish({ ok: false, code: 'E_UNSUPPORTED', explanation: 'ripgrep could not be started' })
        })
        child.on('close', (status) => {
          if (stdout.length > MAX_STDOUT) {
            finish({ ok: false, code: 'E_UNSUPPORTED', explanation: 'ripgrep output was too large' })
            return
          }
          if (timedOut || signal?.aborted) {
            finish({ ok: false, code: 'E_TIMEOUT', explanation: 'ripgrep timed out' })
            return
          }
          if (looksDenied(stderr)) {
            finish({ ok: false, code: 'E_DENIED', explanation: 'ripgrep could not read the tree' })
            return
          }
          if (status === 0 || status === 1) {
            finish({ ok: true, stdout })
            return
          }
          finish({ ok: false, code: 'E_UNSUPPORTED', explanation: 'ripgrep rejected the search' })
        })
      })
    },
  }
}
