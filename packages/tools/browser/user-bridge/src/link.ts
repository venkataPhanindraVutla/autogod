import { randomUUID, timingSafeEqual } from 'node:crypto'
import type { Readable, Writable } from 'node:stream'
import { FrameDecoder, FrameError, encodeFrame } from './framing.js'

export const INSTALL_HELP =
  'The Omnis browser extension is not connected. Install it: run the Omnis bridge installer to register the native host (com.omnis.bridge) for Chrome or Edge, load apps/browser-extension as an unpacked extension, then restart the browser. See packages/tools/browser/user-bridge/README.md.'

export class BridgeUnavailable extends Error {
  constructor(message = INSTALL_HELP) {
    super(message)
    this.name = 'BridgeUnavailable'
  }
}

export class BridgeTimeout extends Error {
  constructor() {
    super('the browser extension did not answer in time')
    this.name = 'BridgeTimeout'
  }
}

export interface ExtensionReply {
  ok: boolean
  result?: unknown
  error?: { code: string; message: string }
}

/** What the capabilities need from the extension connection. */
export interface BridgeLink {
  request(method: string, params: unknown, timeoutMs?: number): Promise<ExtensionReply>
}

function same(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

interface Pending {
  resolve(reply: ExtensionReply): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

/**
 * The browser side of the native-messaging pipe (the host process's own
 * stdio). Every message carries the shared secret; a mismatch is dropped
 * silently and counted. The secret is never logged or put in an error.
 */
export class NativeHostLink implements BridgeLink {
  private readonly decoder = new FrameDecoder()
  private readonly pending = new Map<string, Pending>()
  private connected = false
  private dropCount = 0
  private closed = false

  constructor(
    private readonly options: { input: Readable; output: Writable; secret: string; defaultTimeoutMs?: number },
  ) {
    options.input.on('data', (chunk: Buffer) => this.onData(chunk))
    options.input.on('end', () => this.close())
    options.input.on('close', () => this.close())
  }

  dropped(): number {
    return this.dropCount
  }

  isConnected(): boolean {
    return this.connected && !this.closed
  }

  private onData(chunk: Buffer): void {
    let messages: unknown[]
    try {
      messages = this.decoder.push(chunk)
    } catch (error) {
      if (error instanceof FrameError) this.close()
      return
    }
    for (const message of messages) this.onMessage(message)
  }

  private onMessage(raw: unknown): void {
    if (typeof raw !== 'object' || raw === null) {
      this.dropCount += 1
      return
    }
    const m = raw as Record<string, unknown>
    if (typeof m.secret !== 'string' || !same(m.secret, this.options.secret)) {
      this.dropCount += 1
      return
    }
    if (m.type === 'hello') {
      this.connected = true
      return
    }
    if (typeof m.id !== 'string') {
      this.dropCount += 1
      return
    }
    const pending = this.pending.get(m.id)
    if (!pending) {
      this.dropCount += 1
      return
    }
    this.pending.delete(m.id)
    clearTimeout(pending.timer)
    const error = m.error as { code?: unknown; message?: unknown } | undefined
    pending.resolve({
      ok: m.ok === true,
      result: m.result,
      ...(m.ok !== true && error && typeof error.code === 'string' && typeof error.message === 'string'
        ? { error: { code: error.code, message: error.message } }
        : {}),
    })
  }

  request(method: string, params: unknown, timeoutMs = this.options.defaultTimeoutMs ?? 10_000): Promise<ExtensionReply> {
    if (!this.isConnected()) return Promise.reject(new BridgeUnavailable())
    const id = randomUUID()
    let frame: Buffer
    try {
      frame = encodeFrame({ id, secret: this.options.secret, method, params })
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('could not encode request'))
    }
    return new Promise<ExtensionReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new BridgeTimeout())
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      this.options.output.write(frame)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer)
      pending.reject(new BridgeUnavailable())
      this.pending.delete(id)
    }
  }
}
