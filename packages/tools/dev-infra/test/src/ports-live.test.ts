import { rootsAsGrant } from '../../../../shared/src/testing/grant.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createId } from '../../../../shared/src/index.js'
import { LINUX_LIVE } from '../../shell/src/testing/helper-binary.js'
import {
  createPortHost,
  killPort as raw_killPort,
  lookupPort as raw_lookupPort,
} from './index.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const killPort = rootsAsGrant(raw_killPort)
const lookupPort = rootsAsGrant(raw_lookupPort)

/**
 * T-411 live suite: dev.port.lookup and dev.port.kill against a real listener, read through the
 * Rust helper's proc.listeners and proc.list (no lsof, no ps). Covers UC-DEV-014 on Linux.
 */
const children: ChildProcess[] = []
const dirs: string[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

async function listener(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${port}, '127.0.0.1', () => console.log('up'))`], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  children.push(child)
  await new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve())
    child.once('error', reject)
    child.once('exit', () => reject(new Error('the listener exited')))
  })
  return child
}

const ctx = (dryRun = false) => ({ dryRun, idempotencyKey: createId('t411'), signal: undefined })

describe.skipIf(!LINUX_LIVE)('dev.port.* with the real Linux helper', () => {
  it('lookup names the listening process, owned by this user', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omnis-t411-port-')))
    dirs.push(dir)
    const port = await freePort()
    const child = await listener(port)
    const host = createPortHost({ os: 'linux' })
    const result = await lookupPort({ port, protocol: 'tcp', cwd: dir, roots: [dir], timeout_ms: 10_000 }, ctx(), host)
    expect(result.ok).toBe(true)
    const listeners = (result.after as { listeners: Array<{ pid: number; owned: boolean; command: string; addresses: string[] }> }).listeners
    expect(listeners).toHaveLength(1)
    expect(listeners[0]).toMatchObject({ pid: child.pid, owned: true, addresses: [`127.0.0.1:${port}`] })
  })

  it('kill ends exactly the owner after the ownership check; a port nobody listens on is E_DENIED', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omnis-t411-port-')))
    dirs.push(dir)
    const port = await freePort()
    const child = await listener(port)
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    const host = createPortHost({ os: 'linux' })
    const args = { port, protocol: 'tcp' as const, pid: child.pid!, cwd: dir, roots: [dir], timeout_ms: 10_000 }
    const preview = await killPort(args, ctx(true), host)
    expect(preview.ok).toBe(true)
    expect((preview.after as { planned: number[] }).planned).toContain(child.pid)
    const result = await killPort(args, ctx(), host)
    expect(result.ok).toBe(true)
    await exited
    const gone = await killPort(args, ctx(), host)
    expect(gone.ok).toBe(false)
    expect(gone.error?.code).toBe('E_DENIED')
  })

  it('the helper refuses to be asked about UDP: E_UNSUPPORTED', async () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'omnis-t411-port-')))
    dirs.push(dir)
    const result = await lookupPort({ port: 5353, protocol: 'udp', cwd: dir, roots: [dir], timeout_ms: 5000 }, ctx(), createPortHost({ os: 'linux' }))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })
})
