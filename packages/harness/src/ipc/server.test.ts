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
    await expect(startOmnisd({ socketPath: daemon.socketPath })).rejects.toThrow(/already listening/)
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
