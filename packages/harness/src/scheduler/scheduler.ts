/**
 * Event bus and proactive triggers (T-304). A trigger watches one source
 * (a timer, the calendar, a granted folder, a mailbox) and, once the user has
 * enabled it, starts a task. It never acts silently:
 *
 *   event -> notification (util.notify.send) + trigger.fired{announced}
 *         -> cancel window (default 10 s) -> task.submit {source:'event'}
 *
 * Event payloads (email subject and sender, file paths, calendar titles) are
 * untrusted. They are handed to `task.submit` as `untrusted` context, which the
 * runtime tags in the taint tracker; they are never part of the request text
 * and never stored here. Triggers do not touch tiers or approvals: an event
 * task always asks before tier 2 (the runtime forces that for source `event`).
 *
 * Time is injected (`now`, `timers`) and so are the folder watcher and the
 * invoker, so tests run without a clock, a real mailbox, calendar or notification.
 */
import { realpathSync, watch as fsWatch } from 'node:fs'
import path from 'node:path'
import type { ToolResult } from '@omnis/capability-spec'
import { createId, createLogger, type Logger } from '@omnis/shared'
import { buildGrant, type ToolInvoker } from '../executor/index.js'
import {
  RpcFailure,
  type TaskSubmitParams,
  type TriggerConfig,
  type TriggerFiredPayload,
  type TriggerTarget,
  type TriggerView,
  type UntrustedContext,
} from '../ipc/index.js'
import { nextCron, parseCron } from './cron.js'
import { EMPTY_STATE, openTriggerStore, SEEN_CAP, type TriggerRecord, type TriggerState, type TriggerStore } from './store.js'

export interface Timers {
  set(fn: () => void, ms: number): unknown
  clear(handle: unknown): void
}

export interface FsWatcher {
  close(): void
}
export type WatchFn = (root: string, onChange: (file: string) => void) => FsWatcher

export interface SchedulerOptions {
  /** Where trigger rows live, e.g. `<data dir>/triggers.sqlite`. */
  dbPath: string
  /** `runtime.submit`. */
  submit: (params: TaskSubmitParams, options?: { recipeId?: string }) => { task_id: string }
  /** Reads (calendar, mail search) and the announcement. Should sit behind the launcher's availability check. */
  invoker: ToolInvoker
  emit: (event: { type: string; payload: unknown }) => void
  /** Granted roots (the policy context's). A folder trigger must lie under one. */
  roots: () => readonly string[]
  now?: () => Date
  timers?: Timers
  watch?: WatchFn
  /** Default 10 000 ms. */
  cancelWindowMs?: number
  /** How often timers and pollers are checked. Default 15 000 ms. */
  tickMs?: number
  log?: Logger
}

export interface Scheduler {
  create(input: { name: string; config: TriggerConfig; target: TriggerTarget }): TriggerView
  enable(id: string): TriggerView
  disable(id: string): TriggerView
  remove(id: string): string
  list(): TriggerView[]
  /** Cancels a fire that is inside its window. False when it is unknown or already started. */
  cancelFire(fireId: string): boolean
  /** Arms watchers, runs one tick (a missed timer fires once, here) and schedules the next. */
  start(): Promise<void>
  /** Checks timers and pollers once. Public so tests drive it. */
  tick(): Promise<void>
  /** Resolves when no announcement is being delivered. */
  settled(): Promise<void>
  stop(): void
}

interface PendingFire {
  fireId: string
  trigger: TriggerRecord
  payloads: UntrustedContext[]
  timer: unknown
  announced: boolean
  dead: boolean
}

const MAX_PAYLOADS = 20
const defaultTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
}
const defaultWatch: WatchFn = (root, onChange) => {
  const watcher = fsWatch(root, { recursive: true }, (_event, name) => {
    if (name) onChange(path.join(root, String(name)))
  })
  watcher.on('error', () => {})
  return { close: () => watcher.close() }
}

function view(record: TriggerRecord): TriggerView {
  return {
    id: record.id,
    name: record.name,
    kind: record.kind,
    config: record.config,
    target: record.target,
    enabled: record.enabled,
    created_at: record.createdAt,
    last_fired_at: record.lastFiredAt,
  }
}

/** A target that may reach `comms.meeting.join`: declared, or its text says so. Err towards yes. */
function joinCapable(target: TriggerTarget): boolean {
  const text = target.kind === 'recipe' ? target.request : target.text
  return target.joins_meeting === true || /\bjoin(s|ing)?\b|meeting\.join/i.test(text)
}

function realOrResolved(target: string): string {
  try {
    return realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function list(after: unknown, key: string): unknown[] {
  return isRecord(after) && Array.isArray(after[key]) ? (after[key] as unknown[]) : []
}

function cap(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const store: TriggerStore = openTriggerStore(options.dbPath)
  const log = options.log ?? createLogger()
  const now = options.now ?? (() => new Date())
  const timers = options.timers ?? defaultTimers
  const watch = options.watch ?? defaultWatch
  const cancelWindowMs = options.cancelWindowMs ?? 10_000
  const tickMs = options.tickMs ?? 15_000
  const abort = new AbortController()
  const pendingByTrigger = new Map<string, PendingFire>()
  const pendingByFire = new Map<string, PendingFire>()
  const watchers = new Map<string, FsWatcher>()
  const debounces = new Map<string, { files: Set<string>; timer: unknown }>()
  const nextPollAt = new Map<string, number>()
  const polling = new Set<string>()
  const announcing = new Set<Promise<void>>()
  let tickTimer: unknown
  let stopped = false

  const mustGet = (id: string): TriggerRecord => {
    const found = store.get(id)
    if (!found) throw new RpcFailure('E_UNSUPPORTED', 'unknown trigger')
    return found
  }

  function grantedRoot(root: string): string {
    const resolved = realOrResolved(root)
    if (!options.roots().some((granted) => inside(resolved, realOrResolved(granted)))) {
      throw new RpcFailure('E_DENIED', 'a folder trigger must lie under a granted root')
    }
    return resolved
  }

  function emitFired(fire: PendingFire, phase: TriggerFiredPayload['phase'], extra: { deadline?: string; taskId?: string } = {}): void {
    const payload: TriggerFiredPayload = {
      trigger_id: fire.trigger.id,
      fire_id: fire.fireId,
      kind: fire.trigger.kind,
      name: fire.trigger.name,
      phase,
      cancel_window_ms: phase === 'announced' ? cancelWindowMs : 0,
      deadline: extra.deadline ?? null,
      task_id: extra.taskId ?? null,
      payload_count: fire.payloads.length,
      at: now().toISOString(),
    }
    options.emit({ type: 'trigger.fired', payload })
  }

  // --- announce, cancel window, submit ------------------------------------------

  function dropFire(fire: PendingFire): void {
    fire.dead = true
    if (fire.timer !== undefined) timers.clear(fire.timer)
    pendingByTrigger.delete(fire.trigger.id)
    pendingByFire.delete(fire.fireId)
  }

  function submitFire(fire: PendingFire): void {
    if (fire.dead || stopped) return
    dropFire(fire)
    const target = fire.trigger.target
    const text = target.kind === 'recipe' ? target.request : target.text
    try {
      const { task_id } = options.submit(
        {
          text,
          source: 'event',
          ...(fire.payloads.length > 0 ? { untrusted: fire.payloads } : {}),
          // Armed consent for exactly one meeting (the trigger is scoped to one event id and was enabled by the user).
          ...(fire.trigger.config.kind === 'calendar' && fire.trigger.config.event_id !== undefined && joinCapable(target) ? { context: { meeting_armed: true } } : {}),
        },
        // A recipe target replays by id; `text` is only the task's label.
        target.kind === 'recipe' ? { recipeId: target.recipe_id } : undefined,
      )
      emitFired(fire, 'started', { taskId: task_id })
    } catch (error) {
      log.error('trigger.submit_failed', { trigger: fire.trigger.id, reason: error instanceof Error ? error.name : 'error' })
      emitFired(fire, 'skipped')
    }
  }

  async function notify(fire: PendingFire): Promise<boolean> {
    const seconds = Math.max(1, Math.round(cancelWindowMs / 1000))
    try {
      const result: ToolResult = await options.invoker.invoke({
        nodeId: `trigger-${fire.fireId}`,
        capabilityId: 'util.notify.send',
        rung: 'T0',
        args: { action: 'post', title: cap(`Omnis: ${fire.trigger.name}`, 100), body: `Starting in ${seconds} s. Cancel it in Omnis to stop it.` },
        dryRun: false,
        idempotencyKey: `trigger-fire:${fire.fireId}`,
        // The scheduler's own notification: a fixed text the harness wrote, tier 1, nothing the user must approve.
        grant: buildGrant({ tier: 1, triggers: [], method: 'auto', roots: [], orgDomains: [], taskId: `trigger-fire:${fire.fireId}`, nodeId: `trigger-${fire.fireId}` }),
        signal: abort.signal,
      })
      return result.ok
    } catch {
      return false
    }
  }

  async function deliver(fire: PendingFire): Promise<void> {
    // No notification, no action: a fire that cannot be announced is skipped.
    const delivered = await notify(fire)
    if (fire.dead || stopped) return
    if (!delivered) {
      dropFire(fire)
      emitFired(fire, 'skipped')
      return
    }
    fire.announced = true
    emitFired(fire, 'announced', { deadline: new Date(now().getTime() + cancelWindowMs).toISOString() })
    fire.timer = timers.set(() => submitFire(fire), cancelWindowMs)
  }

  function announce(trigger: TriggerRecord, payloads: UntrustedContext[]): void {
    const existing = pendingByTrigger.get(trigger.id)
    if (existing) {
      // Same trigger already inside its window: its payloads grow, the user is not asked twice.
      existing.payloads.push(...payloads.slice(0, Math.max(0, MAX_PAYLOADS - existing.payloads.length)))
      return
    }
    const fire: PendingFire = { fireId: createId('fire'), trigger, payloads: payloads.slice(0, MAX_PAYLOADS), timer: undefined, announced: false, dead: false }
    pendingByTrigger.set(trigger.id, fire)
    pendingByFire.set(fire.fireId, fire)
    const work = deliver(fire).finally(() => announcing.delete(work))
    announcing.add(work)
  }

  function cancelFor(triggerId: string): void {
    const fire = pendingByTrigger.get(triggerId)
    if (!fire) return
    const announced = fire.announced
    dropFire(fire)
    if (announced) emitFired(fire, 'cancelled')
  }

  // --- sources ------------------------------------------------------------------

  function remember(record: TriggerRecord, state: TriggerState): TriggerRecord {
    return store.update(record.id, { state })
  }

  async function read(record: TriggerRecord, capabilityId: string, rung: 'T0' | 'T1', args: Record<string, unknown>): Promise<unknown | null> {
    try {
      const result = await options.invoker.invoke({
        nodeId: `trigger-${record.id}`,
        capabilityId,
        rung,
        args,
        dryRun: false,
        idempotencyKey: null,
        // A poll is a read (tier 0). A tool that mutates would refuse it for lack of a tier.
        grant: buildGrant({ tier: 0, triggers: [], method: 'auto', roots: [], orgDomains: [], taskId: `trigger-poll:${record.id}`, nodeId: `trigger-${record.id}` }),
        signal: abort.signal,
      })
      return result.ok ? result.after : null
    } catch {
      return null
    }
  }

  async function pollCalendar(record: TriggerRecord): Promise<void> {
    if (record.config.kind !== 'calendar') return
    const lead = record.config.minutes_before * 60_000
    const from = now().getTime()
    const after = await read(record, 'util.calendar.run', 'T0', {
      action: 'query',
      store: 'event',
      start: new Date(from).toISOString(),
      end: new Date(from + lead).toISOString(),
    })
    if (after === null) return
    const fresh: UntrustedContext[] = []
    const seen = [...record.state.seen]
    for (const entry of list(after, 'events')) {
      if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.start !== 'string') continue
      if (record.config.event_id !== undefined && entry.id !== record.config.event_id) continue
      const start = Date.parse(entry.start)
      if (!Number.isFinite(start) || start < from || start > from + lead) continue
      const key = `${entry.id}@${entry.start}`
      if (seen.includes(key)) continue
      seen.push(key)
      if (typeof entry.title === 'string' && entry.title.length > 0) {
        fresh.push({ source: 'tool_output', label: cap(`calendar event ${entry.id}`, 200), text: cap(entry.title, 2000) })
      }
      else fresh.push({ source: 'tool_output', label: cap(`calendar event ${entry.id}`, 200), text: `event ${entry.id}` })
    }
    if (fresh.length === 0) return
    // A single-event trigger is spent once its meeting has fired; arming again is a new click.
    const spent = record.config.event_id !== undefined
    const updated = store.update(record.id, { state: { ...record.state, seen: seen.slice(-SEEN_CAP) }, ...(spent ? { enabled: false, lastFiredAt: now().toISOString() } : {}) })
    announce(updated, fresh)
  }

  async function pollEmail(record: TriggerRecord): Promise<void> {
    if (record.config.kind !== 'email') return
    const after = await read(record, 'comms.message.search', 'T1', {
      connector: record.config.connector,
      account: record.config.account,
      query: record.config.query,
      limit: 20,
    })
    if (after === null) return
    const seen = [...record.state.seen]
    const fresh: UntrustedContext[] = []
    for (const item of list(after, 'items')) {
      if (!isRecord(item) || typeof item.id !== 'string' || seen.includes(item.id)) continue
      seen.push(item.id)
      const text = [item.subject, item.from].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n')
      fresh.push({ source: 'email', label: cap(`email message ${item.id}`, 200), text: text.length > 0 ? cap(text, 2000) : `message ${item.id}` })
    }
    const updated = remember(record, { ...record.state, seen: seen.slice(-SEEN_CAP), baselined: true })
    // The first poll after enabling only records what is already in the mailbox.
    if (record.state.baselined && fresh.length > 0) announce(updated, fresh)
  }

  function startWatch(record: TriggerRecord): void {
    if (record.config.kind !== 'fs' || watchers.has(record.id)) return
    let root: string
    try {
      root = grantedRoot(record.config.root)
    } catch {
      log.error('trigger.fs_root_not_granted', { trigger: record.id })
      return
    }
    const debounceMs = record.config.debounce_ms
    try {
      watchers.set(
        record.id,
        watch(root, (file) => {
          const current = store.get(record.id)
          if (!current?.enabled || stopped) return
          const resolved = path.resolve(file)
          if (!inside(resolved, root)) return
          const state = debounces.get(record.id) ?? { files: new Set<string>(), timer: undefined }
          state.files.add(resolved)
          if (state.timer !== undefined) timers.clear(state.timer)
          state.timer = timers.set(() => {
            debounces.delete(record.id)
            const latest = store.get(record.id)
            if (!latest?.enabled || stopped) return
            const files = [...state.files].slice(0, MAX_PAYLOADS)
            announce(latest, files.map((file) => ({ source: 'document' as const, label: cap(`file change ${file}`, 200), text: cap(file, 2000) })))
          }, debounceMs)
          debounces.set(record.id, state)
        }),
      )
    } catch {
      log.error('trigger.fs_watch_failed', { trigger: record.id })
    }
  }

  function stopWatch(id: string): void {
    watchers.get(id)?.close()
    watchers.delete(id)
    const pending = debounces.get(id)
    if (pending?.timer !== undefined) timers.clear(pending.timer)
    debounces.delete(id)
  }

  function runTimer(record: TriggerRecord): void {
    if (record.config.kind !== 'timer' || record.state.nextRunAt === null) return
    if (Date.parse(record.state.nextRunAt) > now().getTime()) return
    // Once, however many intervals were missed: the next run is computed from now.
    let next: string | null = null
    if (record.config.cron !== undefined) {
      const spec = parseCron(record.config.cron)
      next = spec ? (nextCron(spec, now())?.toISOString() ?? null) : null
    }
    const updated = store.update(record.id, {
      state: { ...record.state, nextRunAt: next },
      enabled: next !== null,
      lastFiredAt: now().toISOString(),
    })
    announce(updated, [])
  }

  async function tick(): Promise<void> {
    if (stopped) return
    const nowMs = now().getTime()
    const jobs: Promise<void>[] = []
    for (const record of store.list()) {
      if (!record.enabled) continue
      if (record.kind === 'timer') {
        runTimer(record)
        continue
      }
      if (record.kind !== 'calendar' && record.kind !== 'email') continue
      if (polling.has(record.id) || pendingByTrigger.has(record.id) || (nextPollAt.get(record.id) ?? 0) > nowMs) continue
      const config = record.config
      nextPollAt.set(record.id, nowMs + (config.kind === 'calendar' || config.kind === 'email' ? config.poll_seconds : 60) * 1000)
      polling.add(record.id)
      jobs.push(
        (record.kind === 'calendar' ? pollCalendar(record) : pollEmail(record)).finally(() => {
          polling.delete(record.id)
        }),
      )
    }
    await Promise.all(jobs)
  }

  function armTick(): void {
    if (stopped) return
    tickTimer = timers.set(() => {
      void tick()
        .catch(() => log.error('trigger.tick_failed'))
        .finally(armTick)
    }, tickMs)
  }

  // --- API ----------------------------------------------------------------------

  function firstRun(config: TriggerConfig): string | null {
    if (config.kind !== 'timer') return null
    if (config.at !== undefined) return new Date(config.at).toISOString()
    const spec = parseCron(config.cron ?? '')
    return spec ? (nextCron(spec, now())?.toISOString() ?? null) : null
  }

  return {
    create(input) {
      const { config } = input
      if (config.kind === 'timer') {
        if (config.cron !== undefined && (!parseCron(config.cron) || firstRun(config) === null)) {
          throw new RpcFailure('E_UNSUPPORTED', 'the cron expression is not valid or never runs')
        }
      }
      if (config.kind === 'fs') grantedRoot(config.root)
      if (joinCapable(input.target) && (config.kind !== 'calendar' || config.event_id === undefined)) {
        throw new RpcFailure('E_DENIED', 'a trigger that can join a meeting must be a calendar trigger scoped to one event id')
      }
      const record: TriggerRecord = {
        id: createId('trigger'),
        name: input.name,
        kind: config.kind,
        config,
        target: input.target,
        // Opt-in: nothing runs until `enable`.
        enabled: false,
        createdAt: now().toISOString(),
        lastFiredAt: null,
        state: EMPTY_STATE,
      }
      store.insert(record)
      return view(record)
    },

    enable(id) {
      const record = mustGet(id)
      if (record.enabled) return view(record)
      if (record.config.kind === 'fs') grantedRoot(record.config.root)
      const next = firstRun(record.config)
      if (record.config.kind === 'timer' && next === null) throw new RpcFailure('E_UNSUPPORTED', 'the timer has no next run')
      const updated = store.update(id, { enabled: true, state: { ...EMPTY_STATE, nextRunAt: next } })
      nextPollAt.delete(id)
      startWatch(updated)
      return view(updated)
    },

    disable(id) {
      mustGet(id)
      const updated = store.update(id, { enabled: false })
      stopWatch(id)
      cancelFor(id)
      nextPollAt.delete(id)
      return view(updated)
    },

    remove(id) {
      mustGet(id)
      stopWatch(id)
      cancelFor(id)
      nextPollAt.delete(id)
      store.remove(id)
      return id
    },

    list() {
      return store.list().map(view)
    },

    cancelFire(fireId) {
      const fire = pendingByFire.get(fireId)
      if (!fire || !fire.announced) return false
      dropFire(fire)
      emitFired(fire, 'cancelled')
      return true
    },

    async start() {
      for (const record of store.list()) if (record.enabled) startWatch(record)
      await tick()
      armTick()
    },

    tick,

    async settled() {
      while (announcing.size > 0) await Promise.all([...announcing])
    },

    stop() {
      if (stopped) return
      stopped = true
      abort.abort()
      if (tickTimer !== undefined) timers.clear(tickTimer)
      for (const id of [...watchers.keys()]) stopWatch(id)
      for (const fire of [...pendingByFire.values()]) dropFire(fire)
      store.close()
    },
  }
}
