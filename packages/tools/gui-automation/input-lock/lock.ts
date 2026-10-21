import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Same file the watchdog holds and releases (apps/watchdog `--lock`). */
export const DEFAULT_INPUT_LOCK_PATH = '/tmp/omnis-input.lock'

/**
 * Monotonic count of PHYSICAL input events. Synthetic events from this package
 * are posted from a private event source, so they never move it.
 */
export interface PhysicalInputSource {
  count(): number | Promise<number>
}

export interface Clock {
  now(): number
  /** Returns a cancel function. The callback may be async. */
  setInterval(callback: () => void | Promise<void>, ms: number): () => void
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setInterval(callback, ms) {
    const timer = setInterval(() => void callback(), ms)
    timer.unref()
    return () => clearInterval(timer)
  },
}

export type YieldReason = 'physical_input' | 'lock_removed' | 'input_source_unavailable'
export type LeaseState = 'held' | 'yielded' | 'released'

export interface InputLockLease {
  readonly signal: AbortSignal
  readonly state: LeaseState
  readonly yieldReason: YieldReason | null
  /** Clock time at which the lease gave up control. */
  readonly yieldedAt: number | null
  /** Reads the sources now. Call before each synthetic event. True when still held. */
  check(): Promise<boolean>
  release(): void
}

export type AcquireResult = { ok: true; lease: InputLockLease } | { ok: false; reason: 'held' }

export interface InputLockOptions {
  lockPath?: string
  source: PhysicalInputSource
  clock?: Clock
  /** Poll period. Detection latency is at most this. */
  pollMs?: number
  /** The contract: control returns within this long after physical input. */
  yieldBudgetMs?: number
}

export interface InputLock {
  acquire(): Promise<AcquireResult>
}

export function createInputLock(options: InputLockOptions): InputLock {
  const lockPath = options.lockPath ?? DEFAULT_INPUT_LOCK_PATH
  const clock = options.clock ?? systemClock
  const pollMs = options.pollMs ?? 50
  const budget = options.yieldBudgetMs ?? 200
  if (pollMs <= 0 || pollMs * 2 > budget) {
    throw new RangeError('pollMs must leave at least half the yield budget for the action in flight')
  }

  async function acquire(): Promise<AcquireResult> {
    try {
      mkdirSync(path.dirname(lockPath), { recursive: true })
      // `wx` is the single-owner test: it fails if the watchdog or another harness holds the file.
      writeFileSync(lockPath, 'held\n', { flag: 'wx', mode: 0o600 })
    } catch {
      return { ok: false, reason: 'held' }
    }
    let baseline: number
    try {
      baseline = await options.source.count()
    } catch {
      rmSync(lockPath, { force: true })
      return { ok: false, reason: 'held' }
    }
    const controller = new AbortController()
    let state: LeaseState = 'held'
    let reason: YieldReason | null = null
    let yieldedAt: number | null = null
    let cancel: () => void = () => {}
    let checking: Promise<boolean> | null = null

    function finish(next: 'yielded' | 'released', why: YieldReason | null): void {
      if (state !== 'held') return
      state = next
      reason = why
      yieldedAt = clock.now()
      cancel()
      // Removing the file first: the mouse and keyboard are free before listeners hear about it.
      rmSync(lockPath, { force: true })
      if (next === 'yielded') controller.abort()
    }

    async function evaluate(): Promise<boolean> {
      if (state !== 'held') return false
      if (!existsSync(lockPath)) {
        // The watchdog released it (kill switch). Do not recreate it.
        finish('yielded', 'lock_removed')
        return false
      }
      try {
        const now = await options.source.count()
        if (now > baseline) finish('yielded', 'physical_input')
      } catch {
        finish('yielded', 'input_source_unavailable')
      }
      return state === 'held'
    }

    function check(): Promise<boolean> {
      // One read at a time; a poll tick and an action check share the result.
      checking ??= evaluate().finally(() => {
        checking = null
      })
      return checking
    }

    cancel = clock.setInterval(() => void check(), pollMs)

    const lease: InputLockLease = {
      signal: controller.signal,
      get state() {
        return state
      },
      get yieldReason() {
        return reason
      },
      get yieldedAt() {
        return yieldedAt
      },
      check,
      release() {
        finish('released', null)
      },
    }
    return { ok: true, lease }
  }

  return { acquire }
}

/** Live source: polls the Swift helper's HID counter. Failure is reported, not hidden. */
export function createHelperInputSource(helper: {
  call(request: { id: string; method: string }): Promise<unknown>
}): PhysicalInputSource {
  return {
    async count() {
      const reply = (await helper.call({ id: 'gui-input-count', method: 'gui.input.count' })) as {
        ok?: boolean
        after?: { count?: unknown }
      }
      const count = reply?.after?.count
      if (!reply?.ok || typeof count !== 'number') throw new Error('input counter unavailable')
      return count
    },
  }
}
