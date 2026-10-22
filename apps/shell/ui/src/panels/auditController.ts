import type { IpcBridge } from '../ipc/bridge'

/** T-503 view state for the ledger and diagnostics panels. Read-only: nothing here edits or deletes a ledger row. */

export interface LedgerRowView {
  seq: number
  time: string
  task: string
  capability: string
  tier: number
  rung: string
  approver: 'user' | 'auto' | 'voice'
  /** The ledger keeps a digest of the result, not the result. The first characters identify it. */
  outcome: string
}

export interface LedgerView {
  /** The announcement text: "Verified", "Chain broken at #N", or an empty string before the check ran. */
  verification: string
  verified: boolean | null
  rows: LedgerRowView[]
  hasMore: boolean
  taskFilter: string
  loading: boolean
  notice: string | null
  /** The export file the daemon wrote, shown after Export. */
  exportedPath: string | null
}

export interface LedgerActions {
  open(): void
  loadMore(): void
  filterByTask(taskId: string): void
  exportLedger(): void
}

export interface DiagnosticsView {
  enabled: boolean
  events: number
  bytes: number
  loaded: boolean
  notice: string | null
  exportedPath: string | null
}

export interface DiagnosticsActions {
  open(): void
  setEnabled(enabled: boolean, method: 'click' | 'key'): void
  exportBundle(): void
}

const PAGE = 50

/** Rows written by the runtime are `<task id>/<node id>`; older rows are just a node id. */
export function taskOfNode(node: string): string {
  const slash = node.indexOf('/')
  return slash > 0 ? node.slice(0, slash) : '-'
}

export function verificationText(result: { ok: true; rows: number } | { ok: false; seq: number }): string {
  return result.ok ? 'Verified' : `Chain broken at #${result.seq}`
}

function message(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'the request failed'
}

function store<V>(initial: V) {
  let view = initial
  const listeners = new Set<() => void>()
  return {
    get: () => view,
    set(next: Partial<V>) {
      view = { ...view, ...next }
      listeners.forEach((listener) => listener())
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

export function createLedgerController(bridge: IpcBridge) {
  const state = store<LedgerView>({ verification: '', verified: null, rows: [], hasMore: false, taskFilter: '', loading: false, notice: null, exportedPath: null })
  let next: number | null = null
  // A newer load supersedes an older one still in flight (a quick filter change must not show stale rows).
  let generation = 0

  async function load(append: boolean): Promise<void> {
    const mine = ++generation
    state.set({ loading: true, notice: null })
    try {
      const filter = state.get().taskFilter.trim()
      const page = await bridge.call('ledger.page', {
        limit: PAGE,
        ...(append && next !== null ? { before_seq: next } : {}),
        ...(filter ? { task_id: filter } : {}),
      })
      if (mine !== generation) return
      next = page.next_before_seq
      const rows = page.records.map<LedgerRowView>((record) => ({
        seq: record.seq,
        time: record.timestamp,
        task: taskOfNode(record.node),
        capability: record.tool,
        tier: record.tier,
        rung: record.rung,
        approver: record.approver,
        outcome: record.result_digest.slice(0, 8),
      }))
      state.set({ rows: append ? [...state.get().rows, ...rows] : rows, hasMore: next !== null, loading: false })
    } catch (error) {
      if (mine === generation) state.set({ loading: false, notice: message(error) })
    }
  }

  async function verify(): Promise<void> {
    try {
      const result = await bridge.call('ledger.verify', {})
      state.set({ verification: verificationText(result), verified: result.ok })
    } catch (error) {
      state.set({ verification: '', verified: null, notice: message(error) })
    }
  }

  const actions: LedgerActions = {
    open() {
      void verify()
      void load(false)
    },
    loadMore() {
      if (next !== null) void load(true)
    },
    filterByTask(taskId) {
      state.set({ taskFilter: taskId })
      next = null
      void load(false)
    },
    exportLedger() {
      void (async () => {
        try {
          const result = await bridge.call('ledger.export', {})
          state.set({ exportedPath: result.path, notice: null })
          await bridge.revealInFinder?.(result.path)
        } catch (error) {
          state.set({ notice: message(error) })
        }
      })()
    },
  }
  return { actions, getView: state.get, subscribe: state.subscribe }
}

export function createDiagnosticsController(bridge: IpcBridge) {
  const state = store<DiagnosticsView>({ enabled: false, events: 0, bytes: 0, loaded: false, notice: null, exportedPath: null })
  const actions: DiagnosticsActions = {
    open() {
      void bridge.call('diagnostics.status', {}).then(
        (status) => state.set({ ...status, loaded: true, notice: null }),
        (error: unknown) => state.set({ notice: message(error) }),
      )
    },
    setEnabled(enabled, method) {
      void bridge.call('settings.diagnostics', { enabled, method }).then(
        (status) => state.set({ ...status, loaded: true, notice: null }),
        (error: unknown) => state.set({ notice: message(error) }),
      )
    },
    exportBundle() {
      void (async () => {
        try {
          const result = await bridge.call('diagnostics.export', {})
          state.set({ exportedPath: result.path, notice: null })
          await bridge.revealInFinder?.(result.path)
        } catch (error) {
          state.set({ notice: message(error) })
        }
      })()
    },
  }
  return { actions, getView: state.get, subscribe: state.subscribe }
}
