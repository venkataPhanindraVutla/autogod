import { rootsAsGrant } from '../../../../shared/src/testing/grant.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createId } from '../../../../shared/src/index.js'
import type { HelperCall } from '../../../../shared/src/platform/index.js'
import {
  createPortHost,
  killPort as raw_killPort,
  lookupPort as raw_lookupPort,
  type PortHost,
} from './index.js'
import { createHelperProcSource } from './proc-helper.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const killPort = rootsAsGrant(raw_killPort)
const lookupPort = rootsAsGrant(raw_lookupPort)

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t411-ports-'))
  dirs.push(dir)
  return dir
}

const ctx = (over: { dryRun?: boolean } = {}) => ({ dryRun: false, idempotencyKey: createId('t411'), signal: undefined, ...over })

interface FakeProc {
  pid: number
  ppid: number
  uid: number
  name: string
}

/** A helper that answers proc.list and proc.listeners from tables, like the Linux helper. */
function fakeHelper(procs: FakeProc[], listeners: Array<{ port: number; pid: number | null; name: string; address?: string }>): HelperCall & { calls: string[] } {
  const calls: string[] = []
  const call: HelperCall = async (method, params) => {
    calls.push(`${method} ${JSON.stringify(params)}`)
    if (method === 'proc.list') {
      const rows = procs.filter((p) => (params.pid === undefined || String(p.pid) === params.pid) && (params.ppid === undefined || String(p.ppid) === params.ppid))
      return { ok: true, after: { processes: rows, truncated: false } }
    }
    if (method === 'proc.listeners') {
      const rows = listeners
        .filter((l) => String(l.port) === params.port)
        .map((l) => ({ protocol: 'tcp', address: l.address ?? '127.0.0.1', port: l.port, pid: l.pid, name: l.name }))
      return { ok: true, after: { listeners: rows } }
    }
    return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'unknown method' } }
  }
  return Object.assign(call, { calls })
}

const PROCS: FakeProc[] = [
  { pid: 100, ppid: 1, uid: 1001, name: 'bash' },
  { pid: 4242, ppid: 100, uid: 1001, name: 'node' },
  { pid: 4243, ppid: 4242, uid: 1001, name: 'next-server' },
  { pid: 1, ppid: 0, uid: 0, name: 'systemd' },
  { pid: 600, ppid: 1, uid: 1001, name: 'sshd' },
  { pid: 77, ppid: 1, uid: 0, name: 'node' },
]

function linuxHost(helper: HelperCall, signaled: number[], over: Partial<PortHost> = {}): PortHost {
  return {
    execute: async () => {
      throw new Error('the shell must not be used on Linux')
    },
    os: 'linux',
    proc: createHelperProcSource(helper),
    uid: 1001,
    selfPid: 88888,
    signal(pid) {
      signaled.push(pid)
    },
    ...over,
  }
}

const args = (dir: string, over: Record<string, unknown> = {}) => ({ port: 3000, protocol: 'tcp' as const, cwd: dir, roots: [dir], timeout_ms: 1000, ...over })

describe('dev.port.* on Linux (native helper proc.listeners and proc.list)', () => {
  it('lookup lists the listener with its uid and ownership, and never uses the shell', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node' }])
    const result = await lookupPort(args(dir), ctx(), linuxHost(helper, []))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ listeners: [{ pid: 4242, uid: 1001, command: 'node', addresses: ['127.0.0.1:3000'], owned: true }] })
  })

  it('a listener whose owner is not visible (no pid) is not reported', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: null, name: '' }])
    const result = await lookupPort(args(dir), ctx(), linuxHost(helper, []))
    expect(result.after).toEqual({ listeners: [] })
  })

  it('UDP is E_UNSUPPORTED with a reason', async () => {
    const dir = scratch()
    const result = await lookupPort(args(dir, { protocol: 'udp' }), ctx(), linuxHost(fakeHelper(PROCS, []), []))
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the Linux helper lists TCP listeners only' })
  })

  it('no helper configured is E_UNSUPPORTED naming OMNIS_NATIVE_HELPER', async () => {
    const dir = scratch()
    const result = await lookupPort(args(dir), ctx(), linuxHost(fakeHelper([], []), [], { proc: undefined }))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('OMNIS_NATIVE_HELPER')
  })

  it('kill signals the owned tree, children first, and never the parent shell', async () => {
    const dir = scratch()
    const signaled: number[] = []
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node' }])
    const preview = await killPort({ ...args(dir), pid: 4242 }, ctx({ dryRun: true }), linuxHost(helper, signaled))
    expect(preview.after).toMatchObject({ planned: [4243, 4242] })
    expect(signaled).toEqual([])
    const result = await killPort({ ...args(dir), pid: 4242 }, ctx(), linuxHost(helper, signaled))
    expect(result.ok).toBe(true)
    expect(signaled).toEqual([4243, 4242])
  })

  it('the Linux protected list and uid ownership refuse system daemons and other users', async () => {
    const dir = scratch()
    for (const [pid, name, uid] of [[600, 'sshd', 1001], [1, 'systemd', 1001], [77, 'node', 0]] as const) {
      const signaled: number[] = []
      const procs = PROCS.map((p) => (p.pid === pid ? { ...p, name, uid } : p))
      const helper = fakeHelper(procs, [{ port: 3000, pid, name }])
      const result = await killPort({ ...args(dir), pid }, ctx(), linuxHost(helper, signaled))
      expect(result.ok, name).toBe(false)
      expect(result.error?.code, name).toBe('E_DENIED')
      expect(signaled, name).toEqual([])
    }
  })

  it('createPortHost on Linux picks the helper source from the environment', () => {
    const previous = process.env.OMNIS_NATIVE_HELPER
    process.env.OMNIS_NATIVE_HELPER = '/nonexistent/omnis-native-helper'
    try {
      const host = createPortHost({ os: 'linux' })
      expect(host.os).toBe('linux')
    } finally {
      if (previous === undefined) delete process.env.OMNIS_NATIVE_HELPER
      else process.env.OMNIS_NATIVE_HELPER = previous
    }
  })
})
