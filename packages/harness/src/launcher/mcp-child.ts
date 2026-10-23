import { spawn, type ChildProcess } from 'node:child_process'

const MAX_LINE_BYTES = 4 * 1_048_576

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

/** The request ran past its deadline. The server is told to stop it. */
export class RequestTimedOut extends Error {}

/** The caller's signal fired. The server is told to stop it. */
export class RequestCancelled extends Error {}

export interface McpChildOptions {
  command: string
  args: readonly string[]
  cwd: string | undefined
  env: NodeJS.ProcessEnv
  requestTimeoutMs: number
  onExit(info: { code: number | null; signal: NodeJS.Signals | null }): void
}

/**
 * One MCP stdio child, newline-delimited JSON-RPC (the framing the T-002 kit
 * speaks). stderr is drained and dropped: it is not allowed into logs.
 * No shell: `command` is executed directly.
 */
export class McpChild {
  private readonly child: ChildProcess
  private readonly pending = new Map<number, Pending>()
  private nextId = 1
  private buffer = ''
  private exited = false
  private spawnError: string | null = null

  constructor(private readonly options: McpChildOptions) {
    this.child = spawn(options.command, [...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    this.child.once('error', (error) => {
      // ENOENT and friends arrive here and no 'exit' follows.
      this.spawnError = `could not spawn ${options.command}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`
      this.finish(null, null)
    })
    this.child.stdout?.setEncoding('utf8')
    this.child.stdout?.on('data', (chunk: string) => this.onData(chunk))
    this.child.stdin?.on('error', () => {})
    this.child.stderr?.on('data', () => {})
    this.child.once('exit', (code, signal) => this.finish(code, signal))
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get isExited(): boolean {
    return this.exited
  }

  private finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.exited = true
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(this.spawnError ?? 'the tool server exited'))
      this.pending.delete(id)
    }
    this.options.onExit({ code, signal })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) {
      this.kill()
      return
    }
    let newline = this.buffer.indexOf('\n')
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline)
      this.buffer = this.buffer.slice(newline + 1)
      if (line.trim().length > 0) this.onLine(line)
      newline = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: { id?: unknown; result?: unknown; error?: { message?: unknown } }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return
    }
    if (typeof message.id !== 'number') return
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) {
      const text = typeof message.error.message === 'string' ? message.error.message : 'request failed'
      entry.reject(new Error(text))
    } else {
      entry.resolve(message.result)
    }
  }

  /**
   * One request. `timeoutMs` overrides the default for a request that does real work (a tool call); a timeout or
   * the caller's `signal` rejects at once and sends MCP `notifications/cancelled`, so the server stops the work too.
   */
  request(method: string, params?: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error('the tool server exited'))
    if (options.signal?.aborted) return Promise.reject(new RequestCancelled(`${method} was cancelled`))
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const stop = (error: Error, reason: string): void => {
        if (!this.pending.delete(id)) return
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (!this.exited) this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason } })}\n`)
        reject(error)
      }
      const onAbort = (): void => stop(new RequestCancelled(`${method} was cancelled`), 'cancelled')
      const timer = setTimeout(() => stop(new RequestTimedOut(`${method} timed out`), 'timed out'), options.timeoutMs ?? this.options.requestTimeoutMs)
      const settle = <T>(done: (value: T) => void) => (value: T): void => {
        options.signal?.removeEventListener('abort', onAbort)
        done(value)
      }
      this.pending.set(id, { resolve: settle(resolve), reject: settle(reject), timer })
      options.signal?.addEventListener('abort', onAbort, { once: true })
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  notify(method: string): void {
    if (this.exited) return
    this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`)
  }

  /** Close stdin so a well-behaved server ends, then SIGKILL after a grace period. */
  async stop(graceMs = 1000): Promise<void> {
    if (this.exited) return
    const gone = new Promise<void>((resolve) => {
      this.child.once('exit', () => resolve())
      this.child.once('error', () => resolve())
    })
    this.child.stdin?.end()
    const timer = setTimeout(() => this.kill(), graceMs)
    await gone
    clearTimeout(timer)
  }

  kill(): void {
    if (!this.exited) this.child.kill('SIGKILL')
  }
}
