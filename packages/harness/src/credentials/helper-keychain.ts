import { spawn } from 'node:child_process'
import { baseEnv } from '@omnis/shared/platform'
import type { KeychainBackend } from './keychain.js'

/**
 * KeychainBackend that talks to the macOS helper binary over stdin/stdout JSON. The binary path
 * comes from configuration (OMNIS_NATIVE_HELPER, alias OMNIS_MACOS_HELPER); the harness never imports the tool package, so
 * the framing is reimplemented here. One process per call: the secret is never in argv or env and
 * the child's stderr is discarded. Thrown messages are fixed text (the adapter drops them anyway).
 */
export interface HelperKeychainOptions {
  binary: string
  /** Test only: a JSON file the helper uses instead of the real Keychain. */
  fixturePath?: string
  timeoutMs?: number
}

export interface HelperKeychainBackend extends KeychainBackend {
  write(name: string, value: string, signal?: AbortSignal): Promise<void>
  remove(name: string, signal?: AbortSignal): Promise<void>
  exists(name: string, signal?: AbortSignal): Promise<boolean>
}

const ACCOUNT = 'omnis'
const MAX_REPLY = 1_000_000

interface Reply {
  ok: boolean
  after: unknown
}

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function callHelper(
  options: HelperKeychainOptions,
  method: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError())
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
    const fail = (text: string): void => finish(() => reject(new Error(text)))
    const onAbort = (): void => finish(() => reject(abortError()))
    const timer = setTimeout(() => fail('keychain helper timed out'), options.timeoutMs ?? 10_000)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.on('error', () => fail('keychain helper could not start'))
    child.on('close', () => fail('keychain helper exited without a reply'))
    child.stdin?.on('error', () => undefined)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk
      if (buffer.length > MAX_REPLY) return fail('keychain helper reply too large')
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      let reply: Reply | null = null
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as { id?: unknown; result?: { ok?: unknown; after?: unknown } }
        if (message.id === 'kc' && typeof message.result?.ok === 'boolean') {
          reply = { ok: message.result.ok, after: message.result.after }
        }
      } catch {
        reply = null
      }
      if (!reply) return fail('keychain helper reply not understood')
      const parsed = reply
      finish(() => resolve(parsed))
    })
    child.stdin?.write(`${JSON.stringify({ id: 'kc', method, params })}\n`)
  })
}

export function createHelperKeychainBackend(options: HelperKeychainOptions): HelperKeychainBackend {
  async function run(method: string, name: string, extra: Record<string, string>, signal?: AbortSignal): Promise<Reply> {
    const reply = await callHelper(options, method, { service: `omnis.cred.${name}`, account: ACCOUNT, ...extra }, signal)
    if (!reply.ok) throw new Error('keychain helper refused the request')
    return reply
  }
  return {
    async read(name, signal) {
      const { after } = await run('keychain.get', name, {}, signal)
      const state = after as { exists?: unknown; secret?: unknown } | null
      if (state?.exists !== true) return null
      if (typeof state.secret !== 'string') throw new Error('keychain helper reply not understood')
      return state.secret
    },
    async write(name, value, signal) {
      await run('keychain.set', name, { secret: value }, signal)
    },
    async remove(name, signal) {
      await run('keychain.delete', name, {}, signal)
    },
    async exists(name, signal) {
      const { after } = await run('keychain.exists', name, {}, signal)
      return (after as { exists?: unknown } | null)?.exists === true
    },
  }
}
