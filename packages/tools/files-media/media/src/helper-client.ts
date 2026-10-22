import { spawn } from 'node:child_process'
import { OmnisError } from '../../../../shared/src/index.js'
import { baseEnv, helperBinary } from '../../../../shared/src/platform/index.js'

/**
 * Reaches the macOS helper by spawning the binary named in OMNIS_MACOS_HELPER and speaking its
 * JSON protocol over stdin/stdout, one process per call. files-media may not import native-os, so
 * this follows the comms gateway's keychain-store: the helper is a separate program, not a module.
 * The child's stderr is discarded and its environment is a bare PATH plus `env` (tests only, for
 * fixture files), so no proxy or credential variable is passed along.
 */
export interface HelperReply {
  ok: boolean
  after: unknown
  error?: { code: string; explanation: string }
}

export interface HelperClient {
  call(method: string, params: Record<string, unknown>, options: { dryRun: boolean; signal?: AbortSignal | undefined }): Promise<HelperReply>
}

const MAX_REPLY = 1_000_000

export function createProcessHelperClient(options: {
  binary: string
  env?: Record<string, string>
  timeoutMs?: number
}): HelperClient {
  return {
    call(method, params, call) {
      return new Promise<HelperReply>((resolve, reject) => {
        if (call.signal?.aborted) return reject(new OmnisError('E_TIMEOUT', 'cancelled before the helper call'))
        const child = spawn(options.binary, [], {
          env: baseEnv(options.env),
          stdio: ['pipe', 'pipe', 'ignore'],
        })
        let buffer = ''
        let settled = false
        const finish = (action: () => void): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          call.signal?.removeEventListener('abort', onAbort)
          child.kill('SIGKILL')
          action()
        }
        const fail = (code: string, text: string): void => finish(() => reject(new OmnisError(code, text)))
        const onAbort = (): void => fail('E_TIMEOUT', 'cancelled during the helper call')
        const timer = setTimeout(() => fail('E_TIMEOUT', 'the macOS helper did not respond'), options.timeoutMs ?? 60_000)
        call.signal?.addEventListener('abort', onAbort, { once: true })
        child.on('error', () => fail('E_UNSUPPORTED', 'the macOS helper could not be started'))
        child.on('close', () => fail('E_UNSUPPORTED', 'the macOS helper exited without a reply'))
        child.stdin.on('error', () => undefined)
        child.stdout.setEncoding('utf8')
        child.stdout.on('data', (chunk: string) => {
          buffer += chunk
          if (buffer.length > MAX_REPLY) return fail('E_UNSUPPORTED', 'the macOS helper reply was too large')
          const newline = buffer.indexOf('\n')
          if (newline === -1) return
          const reply = parseReply(buffer.slice(0, newline))
          if (!reply) return fail('E_UNSUPPORTED', 'the macOS helper reply was not understood')
          finish(() => resolve(reply))
        })
        child.stdin.write(`${JSON.stringify({ id: 'media', method, params, dry_run: call.dryRun })}\n`)
      })
    },
  }
}

function parseReply(line: string): HelperReply | null {
  try {
    const message = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown> }
    const result = message.result
    if (message.id !== 'media' || !result || typeof result.ok !== 'boolean') return null
    const reply: HelperReply = { ok: result.ok, after: result.after }
    const error = result.error as { code?: unknown; explanation?: unknown } | undefined
    if (typeof error?.code === 'string') {
      reply.error = { code: error.code, explanation: typeof error.explanation === 'string' ? error.explanation : 'the helper refused the request' }
    }
    return reply
  } catch {
    return null
  }
}

/** No helper configured: every call is E_UNSUPPORTED with the reason. */
export function createUnavailableHelperClient(explanation: string): HelperClient {
  return {
    call() {
      return Promise.reject(new OmnisError('E_UNSUPPORTED', explanation))
    },
  }
}

export function createHelperClientFromEnv(env: NodeJS.ProcessEnv = process.env): HelperClient {
  const binary = helperBinary(env)
  if (!binary) {
    return createUnavailableHelperClient('the native helper is not configured: set OMNIS_NATIVE_HELPER (or the alias OMNIS_MACOS_HELPER) to the helper binary')
  }
  return createProcessHelperClient({ binary })
}
