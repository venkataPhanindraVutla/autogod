import { spawn } from 'node:child_process'
import { baseEnv, helperBinary } from '@omnis/shared/platform'
import { GatewayError, isAbortError } from './errors.js'
import type { SecureStore } from './secure-store.js'

/**
 * SecureStore backed by the native helper's keychain.* methods (macOS Keychain, Windows Credential Manager, Linux Secret Service). The helper binary is named by
 * configuration (OMNIS_NATIVE_HELPER, alias OMNIS_MACOS_HELPER) and spoken to over stdin/stdout JSON, one process per call:
 * the secret is never in argv or env, and the child's stderr is discarded. Errors carry fixed
 * text only, because the helper's output may hold a secret.
 */
export interface HelperSecureStoreOptions {
  binary: string
  /** Test only: points the helper at a JSON file instead of the real Keychain. */
  fixturePath?: string
  timeoutMs?: number
}

const ACCOUNT = 'omnis'
const NAMESPACE = 'omnis.oauth.'
const MAX_REPLY = 1_000_000

interface HelperReply {
  ok: boolean
  after: unknown
  code?: string
}

function callHelper(
  options: HelperSecureStoreOptions,
  method: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<HelperReply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new GatewayError('E_TIMEOUT', 'aborted before the keychain call'))
    const env: NodeJS.ProcessEnv = baseEnv()
    if (options.fixturePath) env.OMNIS_KEYCHAIN_FIXTURE = options.fixturePath
    const child = spawn(options.binary, [], { env, stdio: ['pipe', 'pipe', 'ignore'] })
    let buffer = ''
    let settled = false
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      child.kill('SIGKILL')
      action()
    }
    const fail = (code: 'E_UNSUPPORTED' | 'E_TIMEOUT', text: string): void =>
      finish(() => reject(new GatewayError(code, text)))
    const onAbort = (): void => fail('E_TIMEOUT', 'aborted during the keychain call')
    const timer = setTimeout(() => fail('E_TIMEOUT', 'the keychain helper did not respond'), options.timeoutMs ?? 10_000)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => fail('E_UNSUPPORTED', 'the keychain helper could not be started'))
    child.on('close', () => fail('E_UNSUPPORTED', 'the keychain helper exited without a reply'))
    child.stdin?.on('error', () => undefined)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > MAX_REPLY) return fail('E_UNSUPPORTED', 'the keychain helper reply was too large')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      const reply = parseReply(buffer.slice(0, newline))
      if (!reply) return fail('E_UNSUPPORTED', 'the keychain helper reply was not understood')
      finish(() => resolve(reply))
    })
    child.stdin?.write(`${JSON.stringify({ id: 'kc', method, params })}\n`)
  })
}

function parseReply(line: string): HelperReply | null {
  try {
    const message = JSON.parse(line) as { id?: unknown; result?: Record<string, unknown> }
    const result = message.result
    if (message.id !== 'kc' || !result || typeof result.ok !== 'boolean') return null
    const error = result.error as { code?: unknown } | undefined
    const reply: HelperReply = { ok: result.ok, after: result.after }
    if (typeof error?.code === 'string') reply.code = error.code
    return reply
  } catch {
    return null
  }
}

export function createHelperSecureStore(options: HelperSecureStoreOptions): SecureStore {
  async function run(method: string, key: string, extra: Record<string, string>, signal?: AbortSignal): Promise<HelperReply> {
    if (!key.startsWith(NAMESPACE)) throw new GatewayError('E_DENIED', 'key is outside the omnis.oauth. namespace')
    let reply: HelperReply
    try {
      reply = await callHelper(options, method, { service: key, account: ACCOUNT, ...extra }, signal)
    } catch (error) {
      if (error instanceof GatewayError) throw error
      throw new GatewayError(isAbortError(error) ? 'E_TIMEOUT' : 'E_UNSUPPORTED', 'keychain call failed')
    }
    if (!reply.ok) {
      throw new GatewayError(reply.code === 'E_DENIED' ? 'E_DENIED' : 'E_UNSUPPORTED', 'the keychain refused the request')
    }
    return reply
  }
  return {
    async get(key, signal) {
      const { after } = await run('keychain.get', key, {}, signal)
      const state = after as { exists?: unknown; secret?: unknown } | null
      if (state?.exists !== true) return null
      if (typeof state.secret !== 'string') throw new GatewayError('E_UNSUPPORTED', 'keychain call failed')
      return state.secret
    },
    async set(key, value, signal) {
      await run('keychain.set', key, { secret: value }, signal)
    },
    async delete(key, signal) {
      await run('keychain.delete', key, {}, signal)
    },
  }
}

/** Tokens stay unavailable (E_UNSUPPORTED, with the reason) when no helper is configured. */
export function createUnavailableSecureStore(explanation: string): SecureStore {
  const unavailable = async (): Promise<never> => {
    throw new GatewayError('E_UNSUPPORTED', explanation)
  }
  return { get: unavailable, set: unavailable, delete: unavailable }
}

export function createSecureStoreFromEnv(env: NodeJS.ProcessEnv): SecureStore {
  const binary = helperBinary(env)
  if (!binary) {
    return createUnavailableSecureStore('no secure token store is configured: set OMNIS_NATIVE_HELPER (or the alias OMNIS_MACOS_HELPER) to the native helper binary')
  }
  return createHelperSecureStore({ binary })
}
