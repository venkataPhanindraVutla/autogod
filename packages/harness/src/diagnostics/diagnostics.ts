import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import type { IpcEvent } from '../ipc/index.js'

/**
 * Local diagnostics (T-503). Off until the user turns them on with a click or key press. Events go to
 * `<dataDir>/diagnostics.jsonl`. The schema is an allowlist: strict, and every string field is a pattern
 * that cannot hold a path, a sentence, an address or a URL. An event with any other field is dropped whole.
 */

export const DIAGNOSTICS_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const DIAGNOSTICS_MAX_BYTES = 10 * 1024 * 1024

export const DIAGNOSTIC_KINDS = [
  'daemon.started',
  'task.created',
  'task.finished',
  'task.failed',
  'task.aborted',
  'task.refused',
  'node.finished',
] as const

const Fields = {
  kind: z.enum(DIAGNOSTIC_KINDS),
  /** Dotted identifier such as `fs.move`. No slash, space or colon, so it cannot carry a path or a URL. */
  capability_id: z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/).optional(),
  tier: z.number().int().min(0).max(3).optional(),
  rung: z.enum(['T0', 'T1', 'T2', 'T3', 'T4', 'T5']).optional(),
  error_code: z.string().regex(/^E_[A-Z0-9_]{1,40}$/).optional(),
  duration_ms: z.number().int().min(0).max(86_400_000).optional(),
  count: z.number().int().min(0).max(100_000).optional(),
}

/** What a caller may pass to `record`. `at` and `app_version` are added by the recorder. */
export const DiagnosticInputSchema = z.strictObject(Fields)
export type DiagnosticInput = z.infer<typeof DiagnosticInputSchema>

/** One line of the file. */
export const DiagnosticEventSchema = z.strictObject({
  at: z.iso.datetime(),
  ...Fields,
  app_version: z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[A-Za-z0-9.]{1,20})?$/),
})
export type DiagnosticEvent = z.infer<typeof DiagnosticEventSchema>

export interface DiagnosticsOptions {
  dataDir: string
  appVersion: string
  now?: () => Date
  maxAgeMs?: number
  maxBytes?: number
}

export interface DiagnosticsStatus {
  enabled: boolean
  events: number
  bytes: number
}

export interface Diagnostics {
  isEnabled(): boolean
  /** Persists the choice. Turning it off keeps the file; the user can still export or let retention age it out. */
  setEnabled(enabled: boolean): DiagnosticsStatus
  /** False when diagnostics are off or the event has a field outside the allowlist. Nothing is written then. */
  record(event: unknown): boolean
  /** Maps a daemon task event to a diagnostic event (ids, tiers, codes, counts and timings only). */
  observe(event: IpcEvent): void
  status(): DiagnosticsStatus
  /** Copies the retained events to `<dataDir>/exports/diagnostics-<timestamp>.jsonl`. */
  exportBundle(): { path: string; events: number }
}

const EVENTS_FILE = 'diagnostics.jsonl'
const CONFIG_FILE = 'diagnostics.json'
export const EXPORT_DIR = 'exports'

export function exportStamp(date: Date): string {
  return date.toISOString().replace(/[-:.]/g, '')
}

/** A new file under `<dataDir>/exports`, never overwriting. The caller supplies a prefix, not a path. */
export function exportPath(dataDir: string, prefix: 'ledger' | 'diagnostics', now: Date): string {
  const dir = path.join(dataDir, EXPORT_DIR)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return path.join(dir, `${prefix}-${exportStamp(now)}.jsonl`)
}

function readConfig(file: string): boolean {
  try {
    const parsed = z.strictObject({ enabled: z.boolean() }).safeParse(JSON.parse(fs.readFileSync(file, 'utf8')))
    return parsed.success && parsed.data.enabled
  } catch {
    return false
  }
}

export function createDiagnostics(options: DiagnosticsOptions): Diagnostics {
  const now = options.now ?? (() => new Date())
  const maxAge = options.maxAgeMs ?? DIAGNOSTICS_MAX_AGE_MS
  const maxBytes = options.maxBytes ?? DIAGNOSTICS_MAX_BYTES
  const eventsFile = path.join(options.dataDir, EVENTS_FILE)
  const configFile = path.join(options.dataDir, CONFIG_FILE)
  let enabled = readConfig(configFile)
  let lastPrune = 0
  // Start times for durations. Bounded: an unfinished task would otherwise stay here forever.
  const started = new Map<string, number>()

  function readEvents(): DiagnosticEvent[] {
    let text: string
    try {
      text = fs.readFileSync(eventsFile, 'utf8')
    } catch {
      return []
    }
    const events: DiagnosticEvent[] = []
    for (const line of text.split('\n')) {
      if (!line) continue
      try {
        const parsed = DiagnosticEventSchema.safeParse(JSON.parse(line))
        if (parsed.success) events.push(parsed.data)
      } catch {
        // A torn or foreign line is dropped at the next rewrite.
      }
    }
    return events
  }

  /** Age first, then size, oldest dropped first. Rewrites through a temp file so a crash keeps the old one. */
  function prune(): void {
    lastPrune = now().getTime()
    if (!fs.existsSync(eventsFile)) return
    const cutoff = lastPrune - maxAge
    let events = readEvents().filter((event) => Date.parse(event.at) >= cutoff)
    let lines = events.map((event) => `${JSON.stringify(event)}\n`)
    let bytes = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0)
    let drop = 0
    while (bytes > maxBytes && drop < lines.length) {
      bytes -= Buffer.byteLength(lines[drop] ?? '')
      drop += 1
    }
    events = events.slice(drop)
    lines = lines.slice(drop)
    const tmp = `${eventsFile}.tmp`
    fs.writeFileSync(tmp, lines.join(''), { mode: 0o600 })
    fs.renameSync(tmp, eventsFile)
  }

  function size(): number {
    try {
      return fs.statSync(eventsFile).size
    } catch {
      return 0
    }
  }

  function status(): DiagnosticsStatus {
    return { enabled, events: readEvents().length, bytes: size() }
  }

  const DAY = 24 * 60 * 60 * 1000

  const diagnostics: Diagnostics = {
    isEnabled: () => enabled,
    setEnabled(next) {
      fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 })
      fs.writeFileSync(configFile, `${JSON.stringify({ enabled: next })}\n`, { mode: 0o600 })
      enabled = next
      if (!next) started.clear()
      return status()
    },
    record(event) {
      if (!enabled) return false
      const input = DiagnosticInputSchema.safeParse(event)
      if (!input.success) return false
      const full: DiagnosticEvent = { at: now().toISOString(), ...input.data, app_version: options.appVersion }
      const checked = DiagnosticEventSchema.safeParse(full)
      if (!checked.success) return false
      const line = `${JSON.stringify(checked.data)}\n`
      fs.mkdirSync(options.dataDir, { recursive: true, mode: 0o700 })
      fs.appendFileSync(eventsFile, line, { mode: 0o600 })
      if (size() > maxBytes || now().getTime() - lastPrune > DAY) prune()
      return true
    },
    observe(event) {
      if (!enabled) return
      const payload = typeof event.payload === 'object' && event.payload !== null ? (event.payload as Record<string, unknown>) : {}
      const taskId = typeof payload.task_id === 'string' ? payload.task_id : ''
      const nodeId = typeof payload.node_id === 'string' ? payload.node_id : ''
      const t = now().getTime()
      const since = (key: string): number | undefined => {
        const begin = started.get(key)
        started.delete(key)
        return begin === undefined ? undefined : Math.max(0, t - begin)
      }
      switch (event.type) {
        case 'task.created':
          if (started.size > 1000) started.clear()
          started.set(taskId, t)
          diagnostics.record({ kind: 'task.created' })
          return
        case 'task.node_started':
          started.set(`${taskId}/${nodeId}`, t)
          return
        case 'task.node_finished': {
          const summary = payload.summary as { error_code?: unknown } | null | undefined
          const code = typeof summary?.error_code === 'string' ? summary.error_code : undefined
          const duration = since(`${taskId}/${nodeId}`)
          diagnostics.record({
            kind: 'node.finished',
            capability_id: payload.capability_id,
            tier: payload.tier,
            rung: payload.rung ?? undefined,
            error_code: code,
            duration_ms: duration,
          })
          return
        }
        case 'task.finished': {
          const nodes = Array.isArray(payload.nodes) ? payload.nodes.length : undefined
          diagnostics.record({ kind: 'task.finished', count: nodes, duration_ms: since(taskId) })
          return
        }
        case 'task.failed':
          diagnostics.record({ kind: 'task.failed', error_code: payload.error_code ?? undefined, duration_ms: since(taskId) })
          return
        case 'task.aborted':
          diagnostics.record({ kind: 'task.aborted', duration_ms: since(taskId) })
          return
        case 'task.refused':
          diagnostics.record({ kind: 'task.refused' })
          return
        default:
      }
    },
    status,
    exportBundle() {
      const events = readEvents()
      const file = exportPath(options.dataDir, 'diagnostics', now())
      fs.writeFileSync(file, events.map((event) => `${JSON.stringify(event)}\n`).join(''), { flag: 'wx', mode: 0o600 })
      return { path: file, events: events.length }
    },
  }
  return diagnostics
}
