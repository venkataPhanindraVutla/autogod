import { rootsAsGrant } from '../../../../shared/src/testing/grant.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createId } from '../../../../shared/src/index.js'
import type { HelperCall } from '../../../../shared/src/platform/index.js'
import {
  createPortHost,
  isOwned,
  killPort as raw_killPort,
  lookupPort as raw_lookupPort,
  windowsImageName,
  type PortHost,
} from './index.js'
import { createHelperProcSource, WINDOWS_OTHER_UID, WINDOWS_OWN_UID } from './proc-helper.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const killPort = rootsAsGrant(raw_killPort)
const lookupPort = rootsAsGrant(raw_lookupPort)

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t401-ports-'))
  dirs.push(dir)
  return dir
}

const ctx = (over: { dryRun?: boolean } = {}) => ({ dryRun: false, idempotencyKey: createId('t401'), signal: undefined, ...over })

interface WinProc {
  pid: number
  ppid: number
  name: string
  owned: boolean
}

type Reply = Awaited<ReturnType<HelperCall>>

/** The Windows helper's proc.list (uid null, state R, owned flag), proc.listeners and proc.kill_tree. */
function fakeHelper(
  procs: WinProc[],
  listeners: Array<{ port: number; pid: number | null; name: string }>,
  kill: (pid: number) => Reply = () => ({ ok: true, after: { signalled: [], remaining: [] } }),
): HelperCall & { calls: string[] } {
  const calls: string[] = []
  const call: HelperCall = async (method, params) => {
    calls.push(`${method} ${JSON.stringify(params)}`)
    if (method === 'proc.list') {
      const rows = procs
        .filter((p) => params.pid === undefined || String(p.pid) === params.pid)
        .map((p) => ({ pid: p.pid, ppid: p.ppid, name: p.name, state: 'R', uid: null, rss_bytes: 1, cpu_ticks: 1, cmdline: `C:\\x\\${p.name}`, owned: p.owned }))
      return { ok: true, after: { processes: rows, truncated: false } }
    }
    if (method === 'proc.listeners') {
      const rows = listeners.filter((l) => String(l.port) === params.port).map((l) => ({ protocol: 'tcp', address: '0.0.0.0', port: l.port, pid: l.pid, name: l.name }))
      return { ok: true, after: { listeners: rows } }
    }
    if (method === 'proc.kill_tree') return kill(Number(params.pid))
    return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'unknown method' } }
  }
  return Object.assign(call, { calls })
}

const PROCS: WinProc[] = [
  { pid: 4, ppid: 0, name: 'System', owned: false },
  { pid: 800, ppid: 4, name: 'services.exe', owned: false },
  { pid: 900, ppid: 800, name: 'svchost.exe', owned: true },
  { pid: 100, ppid: 1, name: 'bash.exe', owned: true },
  { pid: 4242, ppid: 100, name: 'node.exe', owned: true },
  { pid: 4243, ppid: 4242, name: 'esbuild.exe', owned: true },
  { pid: 5000, ppid: 4, name: 'node.exe', owned: false },
]

function winHost(helper: HelperCall, over: Partial<PortHost> = {}): PortHost {
  return {
    execute: async () => {
      throw new Error('the shell must not be used on Windows')
    },
    os: 'win32',
    proc: createHelperProcSource(helper, 'win32'),
    uid: WINDOWS_OWN_UID,
    selfPid: 88888,
    signal() {
      throw new Error('signals do not exist on Windows')
    },
    ...over,
  }
}

const args = (dir: string, over: Record<string, unknown> = {}) => ({ port: 3000, protocol: 'tcp' as const, cwd: dir, roots: [dir], timeout_ms: 1000, ...over })

describe('dev.port.* on Windows (helper proc.listeners, proc.list, proc.kill_tree)', () => {
  it('lookup reports ownership from the helper flag and the protected list, never the shell', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node.exe' }])
    const result = await lookupPort(args(dir), ctx(), winHost(helper))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ listeners: [{ pid: 4242, uid: WINDOWS_OWN_UID, command: 'node.exe', addresses: ['0.0.0.0:3000'], owned: true }] })
  })

  it('a listener owned by another account is reported but not owned', async () => {
    const dir = scratch()
    const result = await lookupPort(args(dir), ctx(), winHost(fakeHelper(PROCS, [{ port: 3000, pid: 5000, name: 'node.exe' }])))
    expect(result.after).toMatchObject({ listeners: [{ pid: 5000, uid: WINDOWS_OTHER_UID, owned: false }] })
  })

  it('a listener whose pid is not visible is not reported, and UDP is E_UNSUPPORTED', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: null, name: '' }])
    expect((await lookupPort(args(dir), ctx(), winHost(helper))).after).toEqual({ listeners: [] })
    const udp = await lookupPort(args(dir, { protocol: 'udp' }), ctx(), winHost(helper))
    expect(udp.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the Windows helper lists TCP listeners only' })
  })

  it('no helper configured is E_UNSUPPORTED naming OMNIS_NATIVE_HELPER on Windows', async () => {
    const dir = scratch()
    const result = await lookupPort(args(dir), ctx(), winHost(fakeHelper([], []), { proc: undefined }))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('OMNIS_NATIVE_HELPER')
    expect(result.error?.explanation).toContain('Windows')
  })

  it('kill plans children first, then ends the tree with one proc.kill_tree call', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node.exe' }])
    const preview = await killPort({ ...args(dir), pid: 4242 }, ctx({ dryRun: true }), winHost(helper))
    expect(preview.after).toMatchObject({ planned: [4243, 4242] })
    expect(helper.calls.some((call) => call.startsWith('proc.kill_tree'))).toBe(false)
    const result = await killPort({ ...args(dir), pid: 4242 }, ctx(), winHost(helper))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ signaled: [4243, 4242], signal: 'TERM' })
    expect(helper.calls.filter((call) => call.startsWith('proc.kill_tree'))).toEqual(['proc.kill_tree {"pid":"4242","signal":"TERM"}'])
  })

  it('the Windows protected list refuses system services even when the helper says they are owned', async () => {
    const dir = scratch()
    for (const [pid, name] of [[900, 'svchost.exe'], [800, 'services.exe'], [4, 'System']] as const) {
      const helper = fakeHelper(PROCS.map((p) => (p.pid === pid ? { ...p, owned: true } : p)), [{ port: 3000, pid, name }])
      const result = await killPort({ ...args(dir), pid }, ctx(), winHost(helper))
      expect(result.ok, name).toBe(false)
      expect(result.error?.code, name).toBe('E_DENIED')
      expect(helper.calls.some((call) => call.startsWith('proc.kill_tree')), name).toBe(false)
    }
  })

  it('a process owned by another account is refused before any kill', async () => {
    const dir = scratch()
    const helper = fakeHelper(PROCS, [{ port: 3000, pid: 5000, name: 'node.exe' }])
    const result = await killPort({ ...args(dir), pid: 5000 }, ctx(), winHost(helper))
    expect(result.error?.code).toBe('E_DENIED')
    expect(helper.calls.some((call) => call.startsWith('proc.kill_tree'))).toBe(false)
  })

  it('a helper refusal or survivors are reported, not hidden', async () => {
    const dir = scratch()
    const denied = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node.exe' }], () => ({ ok: false, failure: { code: 'E_DENIED', explanation: 'permission was refused' } }))
    expect((await killPort({ ...args(dir), pid: 4242 }, ctx(), winHost(denied))).error).toEqual({ code: 'E_DENIED', explanation: 'permission was refused' })
    const survivors = { signalled: [4243, 4242], remaining: [4242] }
    const partial = fakeHelper(PROCS, [{ port: 3000, pid: 4242, name: 'node.exe' }], () => ({ ok: false, failure: { code: 'E_PARTIAL', explanation: 'some processes are still running after the call', after: survivors } }))
    const result = await killPort({ ...args(dir), pid: 4242 }, ctx(), winHost(partial))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_PARTIAL', explanation: 'some processes are still running after the call' })
    expect(result.after).toEqual(survivors)
  })

  it('image names compare without case or .exe', () => {
    expect(windowsImageName('Svchost.EXE')).toBe('svchost')
    expect(isOwned({ pid: 77, uid: WINDOWS_OWN_UID, command: 'LSASS.exe' }, WINDOWS_OWN_UID, 1, 'win32')).toBe(false)
    expect(isOwned({ pid: 77, uid: WINDOWS_OWN_UID, command: 'node.exe' }, WINDOWS_OWN_UID, 1, 'win32')).toBe(true)
    expect(isOwned({ pid: 77, uid: WINDOWS_OTHER_UID, command: 'node.exe' }, WINDOWS_OWN_UID, 1, 'win32')).toBe(false)
  })

  it('createPortHost with a Windows override keeps the helper-based source type', () => {
    const host = createPortHost({ os: 'win32' })
    expect(host.os).toBe('win32')
  })
})
