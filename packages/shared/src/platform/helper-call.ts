import { spawn } from 'node:child_process'
import { baseEnv } from './env.js'

/**
 * One call to the native helper binary: one process, one JSON line each way, a bare environment
 * (no proxy, token or home leaks into it). Tool packages may not import native-os, so the helper
 * stays a separate program; this is the single place that speaks to it for read-only calls.
 */
export type HelperFailureCode = 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' | 'E_PARTIAL'
/** `after` is the helper's own report of a partial change (`proc.kill_tree`'s survivors), when it sent one. */
export type HelperFailure = { code: HelperFailureCode; explanation: string; after?: unknown }
export type HelperCallResult = { ok: true; after: unknown } | { ok: false; failure: HelperFailure }
export type HelperCall = (method: string, params: Record<string, string>, signal: AbortSignal | undefined) => Promise<HelperCallResult>

/** Codes a helper reply keeps; anything else it says is reported as unsupported. */
const PASSED_THROUGH = new Set<unknown>(['E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] satisfies HelperFailureCode[])

const MAX_REPLY = 2_100_000
const TIMEOUT_MS = 15_000

export function createHelperCall(binary: string): HelperCall {
  return (method, params, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) return resolve({ ok: false, failure: { code: 'E_TIMEOUT', explanation: 'the call was aborted' } })
      const child = spawn(binary, [], { env: baseEnv(), stdio: ['pipe', 'pipe', 'ignore'] })
      let buffer = ''
      let settled = false
      const done = (value: HelperCallResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        child.kill('SIGKILL')
        resolve(value)
      }
      const fail = (code: HelperFailureCode, explanation: string): void => done({ ok: false, failure: { code, explanation } })
      const onAbort = (): void => fail('E_TIMEOUT', 'the call was aborted')
      const timer = setTimeout(() => fail('E_TIMEOUT', 'the native helper did not respond'), TIMEOUT_MS)
      signal?.addEventListener('abort', onAbort, { once: true })
      child.on('error', () => fail('E_UNSUPPORTED', 'the native helper could not be started'))
      child.on('close', () => fail('E_UNSUPPORTED', 'the native helper exited without a reply'))
      child.stdin.on('error', () => undefined)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', (chunk: string) => {
        buffer += chunk
        if (buffer.length > MAX_REPLY) return fail('E_UNSUPPORTED', 'the native helper reply was too large')
        const newline = buffer.indexOf('\n')
        if (newline === -1) return
        try {
          const message = JSON.parse(buffer.slice(0, newline)) as { result?: { ok?: unknown; after?: unknown; error?: { code?: unknown; explanation?: unknown } } }
          const result = message.result
          if (!result || typeof result.ok !== 'boolean') return fail('E_UNSUPPORTED', 'the native helper reply was not understood')
          if (result.ok) return done({ ok: true, after: result.after })
          const code = PASSED_THROUGH.has(result.error?.code) ? (result.error?.code as HelperFailureCode) : 'E_UNSUPPORTED'
          const text = typeof result.error?.explanation === 'string' ? result.error.explanation : 'the native helper refused the request'
          const partial = code === 'E_PARTIAL' && result.after !== undefined && result.after !== null ? { after: result.after } : {}
          return done({ ok: false, failure: { code, explanation: text, ...partial } })
        } catch {
          return fail('E_UNSUPPORTED', 'the native helper reply was not understood')
        }
      })
      child.stdin.write(`${JSON.stringify({ id: 'proc', method, params, dry_run: false })}\n`)
    })
}

