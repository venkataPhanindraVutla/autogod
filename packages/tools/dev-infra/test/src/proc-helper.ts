import { createHelperCall, helperBinary, type HelperCall, type HelperFailure } from '../../../../shared/src/platform/index.js'
import type { LsofRow, ProcRow } from './lsof.js'

/**
 * Port and process reads through the native helper's `proc.listeners` and `proc.list` (ADR-0010 §5),
 * which replace `lsof` and `ps` on Linux. This folder may not import native-os, so the helper is
 * a separate program: one process per call, one JSON line each way, a bare environment.
 */
export type ProcFailure = HelperFailure
export type ProcRead<T> = { ok: true; rows: T[] } | { ok: false; failure: ProcFailure }

export interface ProcSource {
  listeners(protocol: 'tcp' | 'udp', port: number, signal: AbortSignal | undefined): Promise<ProcRead<LsofRow>>
  processes(signal: AbortSignal | undefined): Promise<ProcRead<ProcRow>>
}

interface RawProcess {
  pid?: unknown
  ppid?: unknown
  name?: unknown
  uid?: unknown
}

interface RawListener {
  protocol?: unknown
  address?: unknown
  port?: unknown
  pid?: unknown
  name?: unknown
}

const isId = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0

export function createHelperProcSource(call: HelperCall): ProcSource {
  const processes = async (signal: AbortSignal | undefined, params: Record<string, string> = {}): Promise<ProcRead<ProcRow>> => {
    const reply = await call('proc.list', params, signal)
    if (!reply.ok) return { ok: false, failure: reply.failure }
    const list = (reply.after as { processes?: unknown } | null)?.processes
    if (!Array.isArray(list)) return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'the process table could not be read' } }
    const rows: ProcRow[] = []
    for (const entry of list as RawProcess[]) {
      if (isId(entry.pid) && isId(entry.ppid) && isId(entry.uid) && typeof entry.name === 'string') {
        rows.push({ pid: entry.pid, ppid: entry.ppid, uid: entry.uid, command: entry.name })
      }
    }
    return { ok: true, rows }
  }
  return {
    processes: (signal) => processes(signal),
    async listeners(protocol, port, signal) {
      if (protocol === 'udp') {
        return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'the Linux helper lists TCP listeners only' } }
      }
      const reply = await call('proc.listeners', { port: String(port) }, signal)
      if (!reply.ok) return { ok: false, failure: reply.failure }
      const list = (reply.after as { listeners?: unknown } | null)?.listeners
      if (!Array.isArray(list)) return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'the helper did not return a port table' } }
      const byPid = new Map<number, LsofRow>()
      for (const entry of list as RawListener[]) {
        // A socket whose owner is not visible in /proc (another user's process) has no pid: it cannot be acted on.
        if (!isId(entry.pid) || entry.pid <= 0 || typeof entry.address !== 'string' || !isId(entry.port)) continue
        const address = entry.address.includes(':') ? `[${entry.address}]:${entry.port}` : `${entry.address}:${entry.port}`
        const known = byPid.get(entry.pid)
        if (known) known.addresses.push(address)
        else byPid.set(entry.pid, { pid: entry.pid, command: typeof entry.name === 'string' ? entry.name : '', uid: -1, addresses: [address] })
      }
      for (const row of byPid.values()) {
        const owner = await processes(signal, { pid: String(row.pid) })
        const info = owner.ok ? owner.rows[0] : undefined
        if (!owner.ok) return owner
        // The process ended between the two reads: it no longer listens, so it is not a result.
        if (!info) {
          byPid.delete(row.pid)
          continue
        }
        row.uid = info.uid
        if (row.command === '') row.command = info.command
      }
      return { ok: true, rows: [...byPid.values()].filter((row) => row.command !== '') }
    },
  }
}

/** The helper-backed source on Linux when OMNIS_NATIVE_HELPER names a binary; otherwise none. */
export function procSourceFromEnv(env: NodeJS.ProcessEnv = process.env): ProcSource | undefined {
  const binary = helperBinary(env)
  return binary ? createHelperProcSource(createHelperCall(binary)) : undefined
}
