import { spawn } from 'node:child_process'
import { OmnisError } from '../../../../shared/src/index.js'

/**
 * The only way this folder starts `osascript`, `sips` and `screencapture`. Arguments are an argv
 * array and `shell` is false, so a value is never parsed by a shell. Tests inject a fake.
 */
export interface ExecRequest {
  command: string
  args: readonly string[]
  signal?: AbortSignal | undefined
  timeoutMs?: number
}

export interface ExecResult {
  status: number | null
  stdout: string
  stderr: string
}

export interface CommandExecutor {
  run(request: ExecRequest): Promise<ExecResult>
}

const MAX_OUTPUT = 65_536
const DEFAULT_TIMEOUT_MS = 15_000

export function createSpawnExecutor(): CommandExecutor {
  return {
    run(request) {
      return new Promise<ExecResult>((resolve, reject) => {
        if (request.signal?.aborted) return reject(new OmnisError('E_TIMEOUT', `${request.command} was cancelled`))
        const child = spawn(request.command, [...request.args], {
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
        let stdout = ''
        let stderr = ''
        let settled = false
        const finish = (action: () => void): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          request.signal?.removeEventListener('abort', onAbort)
          action()
        }
        const onAbort = (): void => {
          child.kill('SIGKILL')
          finish(() => reject(new OmnisError('E_TIMEOUT', `${request.command} was cancelled`)))
        }
        const timer = setTimeout(() => {
          child.kill('SIGKILL')
          finish(() => reject(new OmnisError('E_TIMEOUT', `${request.command} timed out`)))
        }, request.timeoutMs ?? DEFAULT_TIMEOUT_MS)
        request.signal?.addEventListener('abort', onAbort, { once: true })
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          if (stdout.length < MAX_OUTPUT) stdout += chunk
        })
        child.stderr.on('data', (chunk: string) => {
          if (stderr.length < MAX_OUTPUT) stderr += chunk
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          const text =
            error.code === 'ENOENT' ? `${request.command} is not installed` : `${request.command} could not be started`
          finish(() => reject(new OmnisError('E_UNSUPPORTED', text)))
        })
        child.on('close', (status) => finish(() => resolve({ status, stdout, stderr })))
      })
    },
  }
}
