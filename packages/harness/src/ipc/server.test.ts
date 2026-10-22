import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { rpcCall, subscribe } from './client.js'
import { startOmnisd, type Omnisd } from './server.js'

const running: Omnisd[] = []

afterEach(async () => {
  while (running.length > 0) {
    const daemon = running.pop()
    if (daemon) await daemon.stop()
  }
})

function socketPath(): string {
  return path.join(os.tmpdir(), `omnisd-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.sock`)
}

async function boot(): Promise<Omnisd> {
  const daemon = await startOmnisd({ socketPath: socketPath() })
  running.push(daemon)
  return daemon
}

describe('T-003 harness daemon IPC', () => {
  it('Daemon starts and stops cleanly', async () => {
    const daemon = await boot()
    expect(fs.existsSync(daemon.socketPath)).toBe(true)
    await daemon.stop()
    running.pop()
    expect(fs.existsSync(daemon.socketPath)).toBe(false)
    await expect(daemon.stop()).resolves.toBeUndefined()
    await expect(rpcCall(daemon.socketPath, 'ping')).rejects.toThrow()
  })

  it('ping RPC works', async () => {
    const daemon = await boot()
    await expect(rpcCall(daemon.socketPath, 'ping')).resolves.toEqual({ pong: true })
  })

  it('event stream test passes', async () => {
    const daemon = await boot()
    const received: Array<{ type: string; payload: unknown }> = []
    const stream = await subscribe(daemon.socketPath, (event) => {
      received.push(event)
    })
    daemon.emit({ type: 'step', payload: { id: 'n1', state: 'done' } })
    await waitFor(() => received.length > 0)
    expect(received[0]).toEqual({ type: 'step', payload: { id: 'n1', state: 'done' } })
    stream.close()
  })

  it('socket file mode is 0600', async () => {
    const daemon = await boot()
    const mode = fs.statSync(daemon.socketPath).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('start fails when a daemon is already listening', async () => {
    const daemon = await boot()
    await expect(startOmnisd({ socketPath: daemon.socketPath })).rejects.toThrow(/another omnisd is already listening/)
  })

  it('start replaces a stale socket file that nothing listens on', async () => {
    const stale = socketPath()
    fs.writeFileSync(stale, '')
    const daemon = await startOmnisd({ socketPath: stale })
    running.push(daemon)
    expect(await rpcCall(daemon.socketPath, 'ping')).toBeDefined()
  })

  it('stop leaves a socket that a newer daemon now owns', async () => {
    const first = await startOmnisd({ socketPath: socketPath() })
    // A newer daemon takes the path while the first is still running.
    fs.rmSync(first.socketPath)
    const second = await startOmnisd({ socketPath: first.socketPath })
    running.push(second)
    await first.stop()
    expect(fs.existsSync(second.socketPath)).toBe(true)
    expect(await rpcCall(second.socketPath, 'ping')).toBeDefined()
  })

  it('rejects an unknown method and a malformed line', async () => {
    const daemon = await boot()
    await expect(rpcCall(daemon.socketPath, 'shutdown')).rejects.toThrow(/method not found/)
    const response = await sendRaw(daemon.socketPath, 'not-json\n')
    expect(response.error).toMatchObject({ code: -32700 })
  })
})

function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer)
        resolve()
        return
      }
      if (Date.now() - started > 1000) {
        clearInterval(timer)
        reject(new Error('timed out waiting for an event'))
      }
    }, 10)
  })
}

function sendRaw(socketPath: string, payload: string): Promise<{ error?: { code: number } }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let buffer = ''
    socket.setEncoding('utf8')
    socket.once('error', reject)
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline === -1) return
      socket.end()
      resolve(JSON.parse(buffer.slice(0, newline)) as { error?: { code: number } })
    })
    socket.on('connect', () => {
      socket.write(payload)
    })
  })
}

describe('T-403 IPC hello token and daemon.halt (ADR-0010 §3)', () => {
  const TOKEN = 'a'.repeat(64)

  async function bootWithToken(halt?: () => number): Promise<Omnisd> {
    const daemon = await startOmnisd({ socketPath: socketPath(), token: TOKEN, ...(halt ? { halt } : {}) })
    running.push(daemon)
    return daemon
  }

  /** Writes `payload`, then resolves with everything received until the server closes or 300 ms pass. */
  function probe(address: string, payload: string): Promise<{ received: string; closed: boolean }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(address)
      let received = ''
      let closed = false
      socket.setEncoding('utf8')
      socket.once('error', reject)
      socket.on('data', (chunk: string) => {
        received += chunk
      })
      socket.on('close', () => {
        closed = true
        resolve({ received, closed })
      })
      socket.on('connect', () => socket.write(payload))
      setTimeout(() => {
        socket.destroy()
        resolve({ received, closed })
      }, 300)
    })
  }

  const hello = (token: string) => `${JSON.stringify({ jsonrpc: '2.0', method: 'ipc.hello', params: { token } })}\n`
  const ping = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`
  const halt = `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'daemon.halt' })}\n`

  it('a request without a hello closes the connection with no reply', async () => {
    const daemon = await bootWithToken()
    expect(await probe(daemon.socketPath, ping)).toEqual({ received: '', closed: true })
  })

  it('a wrong token closes the connection with no reply, even when a request follows', async () => {
    const daemon = await bootWithToken()
    expect(await probe(daemon.socketPath, hello('b'.repeat(64)) + ping)).toEqual({ received: '', closed: true })
    expect(await probe(daemon.socketPath, hello('') + ping)).toEqual({ received: '', closed: true })
    expect(await probe(daemon.socketPath, `{"jsonrpc":"2.0","method":"ipc.hello"}\n${ping}`)).toEqual({ received: '', closed: true })
  })

  it('a correct hello (a notification, so no reply) lets requests through', async () => {
    const daemon = await bootWithToken()
    const { received } = await probe(daemon.socketPath, hello(TOKEN) + ping)
    expect(JSON.parse(received.trim())).toEqual({ jsonrpc: '2.0', id: 1, result: { pong: true } })
  })

  it('the Node client sends the hello from its token option or OMNIS_IPC_TOKEN', async () => {
    const daemon = await bootWithToken()
    await expect(rpcCall(daemon.socketPath, 'ping', undefined, { token: TOKEN })).resolves.toEqual({ pong: true })
    await expect(rpcCall(daemon.socketPath, 'ping', undefined, { token: 'wrong' })).rejects.toThrow(/closed/)
    process.env.OMNIS_IPC_TOKEN = TOKEN
    try {
      await expect(rpcCall(daemon.socketPath, 'ping')).resolves.toEqual({ pong: true })
    } finally {
      delete process.env.OMNIS_IPC_TOKEN
    }
    await expect(rpcCall(daemon.socketPath, 'ping')).rejects.toThrow(/closed/)
  })

  it('daemon.halt aborts only for a hello-authenticated connection', async () => {
    let halts = 0
    const daemon = await bootWithToken(() => ++halts)
    const { received } = await probe(daemon.socketPath, hello(TOKEN) + halt)
    expect(JSON.parse(received.trim())).toEqual({ jsonrpc: '2.0', id: 2, result: { halted: true, aborted: 1 } })
    expect(halts).toBe(1)
    // No token configured: nothing can be authenticated, so halt is refused as an unknown method.
    const open = await startOmnisd({ socketPath: socketPath(), halt: () => ++halts, warn: () => {} })
    running.push(open)
    const refused = await probe(open.socketPath, hello(TOKEN) + halt)
    expect(JSON.parse(refused.received.trim())).toMatchObject({ id: 2, error: { code: -32601 } })
    expect(halts).toBe(1)
  })

  it('daemon.halt is internal: absent from IPC_METHODS and from the shell allowlist', async () => {
    const { IPC_METHODS } = await import('./methods.js')
    expect(Object.keys(IPC_METHODS)).not.toContain('daemon.halt')
    expect(Object.keys(IPC_METHODS)).not.toContain('ipc.hello')
    const allowlist = JSON.parse(
      fs.readFileSync(path.resolve(import.meta.dirname, '../../../../apps/shell/src-tauri/allowed-methods.json'), 'utf8'),
    ) as { ipc_methods: string[]; extra: string[] }
    expect([...allowlist.ipc_methods, ...allowlist.extra]).not.toContain('daemon.halt')
    expect([...allowlist.ipc_methods, ...allowlist.extra]).not.toContain('ipc.hello')
  })
})
