import { spawn, type ChildProcess } from 'node:child_process'
import { baseEnv, currentPlatform, killTree } from '@omnis/shared/platform'

/**
 * Closed set from `@omnis/capability-spec`. This package cannot depend on it
 * until the integrator adds the workspace link to the lockfile.
 */
export const HELPER_ERROR_CODES = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const
export type HelperErrorCode = (typeof HELPER_ERROR_CODES)[number]

export interface HelperToolResult {
  ok: boolean
  dry_run: boolean
  before: unknown
  after: unknown
  undo_handle: string | null
  undo_unavailable_reason?: string
  error?: { code: HelperErrorCode; explanation: string }
}

export interface HelperCall {
  id: string
  method: string
  params?: Record<string, string>
  dry_run?: boolean
}

export interface HelperSession {
  call(request: HelperCall): Promise<HelperToolResult>
  close(): void
}

export function spawnHelper(options: {
  binary: string
  cwd?: string
  fixturePath?: string
  /** Extra variables for the helper, such as `OMNIS_<GROUP>_FIXTURE`. The parent environment is not passed through. */
  env?: Record<string, string>
  timeoutMs?: number
}): HelperSession {
  const timeoutMs = options.timeoutMs ?? 5_000
  // The platform's base env (PATH, plus the Windows or Linux session variables), then the caller's additions.
  const env: NodeJS.ProcessEnv = baseEnv(options.env)
  if (options.fixturePath) env.OMNIS_PERMISSION_FIXTURE = options.fixturePath
  let child: ChildProcess
  try {
    child = spawn(options.binary, [], {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // A process group to kill as a unit exists on Unix only; Windows trees go through killTree.
      detached: currentPlatform().os !== 'win32',
    })
  } catch {
    return {
      call: async () => rejected('E_UNSUPPORTED', 'helper process failed'),
      close() {},
    }
  }
  // Stderr is discarded. A helper crash must not carry a secret out through the tool result.
  child.stderr?.resume()
  const stdin = child.stdin
  const stdout = child.stdout
  if (!stdin || !stdout) {
    child.kill('SIGKILL')
    return {
      call: async () => rejected('E_UNSUPPORTED', 'helper process failed'),
      close() {},
    }
  }
  const input = stdin
  const output = stdout
  let stopped = false
  function stop(): void {
    if (stopped) return
    stopped = true
    closed = true
    input.destroy()
    output.destroy()
    child.stderr?.destroy()
    if (child.pid) {
      void killTree(child.pid)
      try {
        child.kill('SIGKILL')
      } catch {
        // The process already exited.
      }
    }
    child.unref()
  }

  output.setEncoding('utf8')
  let buffer = ''
  let overflow = false
  const lines: string[] = []
  const waiters: Array<(line: string | null) => void> = []
  let closed = false
  let chain: Promise<void> = Promise.resolve()

  function deliver(line: string | null): void {
    const waiter = waiters.shift()
    if (waiter) waiter(line)
    else if (line !== null) lines.push(line)
  }

  output.on('data', (chunk: string) => {
    if (overflow) return
    buffer += chunk
    if (buffer.length > 2_000_000) {
      overflow = true
      buffer = ''
      deliver(null)
      return
    }
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      deliver(line)
      newline = buffer.indexOf('\n')
    }
  })
  output.on('end', () => deliver(null))
  child.on('error', () => {
    closed = true
    deliver(null)
  })
  child.on('exit', () => {
    closed = true
  })

  function readLine(): Promise<string | null> {
    const queued = lines.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const index = waiters.indexOf(finish)
        if (index !== -1) waiters.splice(index, 1)
        resolve(null)
      }, timeoutMs)
      timer.unref()
      function finish(line: string | null): void {
        clearTimeout(timer)
        resolve(line)
      }
      waiters.push(finish)
    })
  }

  async function invoke(request: HelperCall): Promise<HelperToolResult> {
    if (closed || overflow) return rejected('E_UNSUPPORTED', 'helper process failed')
    const body: Record<string, unknown> = { id: request.id, method: request.method }
    if (request.params) body.params = request.params
    if (request.dry_run !== undefined) body.dry_run = request.dry_run
    input.write(`${JSON.stringify(body)}\n`)
    const line = await readLine()
    if (line === null) {
      stop()
      return rejected(overflow ? 'E_UNSUPPORTED' : 'E_TIMEOUT', overflow ? 'helper process failed' : 'the helper did not respond before the deadline')
    }
    return parseHelperLine(line, request.id)
  }

  return {
    call(request) {
      const run = chain.then(() => invoke(request))
      chain = run.then(
        () => undefined,
        () => undefined,
      )
      return run
    },
    close() {
      stop()
    },
  }
}

export function parseHelperLine(line: string, expectedId: string): HelperToolResult {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return rejected('E_UNSUPPORTED', 'helper response is not valid JSON')
  }
  if (typeof value !== 'object' || value === null) {
    return rejected('E_UNSUPPORTED', 'helper response does not match the contract')
  }
  const message = value as { id?: unknown; result?: unknown }
  if (message.id !== expectedId) {
    return rejected('E_UNSUPPORTED', 'helper response does not match the contract')
  }
  const result = parseToolResult(message.result)
  if (!result) return rejected('E_UNSUPPORTED', 'helper response does not match the contract')
  return result
}

function parseToolResult(value: unknown): HelperToolResult | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const result = value as Record<string, unknown>
  if (typeof result.ok !== 'boolean' || typeof result.dry_run !== 'boolean') return undefined
  if (!('before' in result) || !('after' in result) || !('undo_handle' in result)) return undefined
  const handle = result.undo_handle
  const reason = result.undo_unavailable_reason
  if (handle === null) {
    if (typeof reason !== 'string' || reason.length === 0) return undefined
  } else if (typeof handle !== 'string' || handle.length === 0) {
    return undefined
  } else if (reason !== undefined) {
    return undefined
  }
  let error: HelperToolResult['error']
  if ('error' in result && result.error !== undefined) {
    if (typeof result.error !== 'object' || result.error === null) return undefined
    const body = result.error as { code?: unknown; explanation?: unknown }
    if (typeof body.code !== 'string' || !isErrorCode(body.code)) return undefined
    if (typeof body.explanation !== 'string' || body.explanation.length === 0) return undefined
    error = { code: body.code, explanation: body.explanation }
  }
  if (result.ok && error) return undefined
  if (!result.ok && !error) return undefined
  const parsed: HelperToolResult = {
    ok: result.ok,
    dry_run: result.dry_run,
    before: result.before,
    after: result.after,
    undo_handle: handle,
  }
  if (handle === null && typeof reason === 'string') parsed.undo_unavailable_reason = reason
  if (error) parsed.error = error
  return parsed
}

function isErrorCode(value: string): value is HelperErrorCode {
  return (HELPER_ERROR_CODES as readonly string[]).includes(value)
}

function rejected(code: HelperErrorCode, explanation: string): HelperToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the request was rejected before it ran',
    error: { code, explanation },
  }
}
