import { defineCapability, type ErrorCode } from '../../../../../capability-spec/src/index.js'
import { createLogger, defineTool, type Logger, type ToolContext, type ToolResultBody } from '../../../../../shared/src/index.js'
import { z } from '../../../../../capability-spec/node_modules/zod/index.js'
import type { NativeOsServer, NativeOsTool } from '../registry.js'

/**
 * Sleep, restart and shutdown share one id (UC-SYS-014). The contract has no
 * escalation trigger for a power action, and an argument must not lower a
 * tier, so the capability stays at tier 3. That is what keeps shutdown at
 * tier 3 when the same call can also sleep.
 */
const TRANSITION_TIER = 3 as const

const LIVE_ACTIONS = ['sleep', 'restart', 'shutdown'] as const
type LiveAction = (typeof LIVE_ACTIONS)[number]
type ProfileName = 'low_power' | 'balanced'

const whenSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('now') }),
  z.object({ kind: z.literal('delay'), seconds: z.number().int().min(1).max(604_800) }),
  z.object({
    kind: z.literal('at'),
    at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/),
  }),
  z.object({ kind: z.literal('after_exit'), pid: z.number().int().min(1).max(2_147_483_647) }),
])

const transitionArgs = z.object({
  action: z.enum(['sleep', 'restart', 'shutdown', 'hibernate']),
  force: z.boolean().optional(),
  confirmed: z.boolean().optional(),
  when: whenSchema.optional(),
})

const profileArgs = z
  .object({
    profile: z.enum(['low_power', 'balanced', 'high_performance']).optional(),
    undo_handle: z.string().min(1).max(64).optional(),
  })
  .superRefine((value, ctx) => {
    const hasProfile = value.profile !== undefined
    const hasUndo = value.undo_handle !== undefined
    if (hasProfile === hasUndo) {
      ctx.addIssue({ code: 'custom', message: 'profile or undo', path: ['profile'] })
    }
  })

const batteryArgs = z.object({
  include_processes: z.boolean().optional(),
})

const resourceArgs = z.object({
  anomaly_limit: z.number().int().min(1).max(5).optional(),
})

// The cast keeps defineCapability callable when this file's Zod module identity
// differs from the copy capability-spec imported. Runtime still receives the schema.
export const transitionCapability = defineCapability({
  id: 'native.power.transition',
  tier: TRANSITION_TIER,
  rungs: ['T0'],
  args: transitionArgs as never,
  dry_run: true,
  idempotency_key: 'native.power.transition',
  tier_escalation: [],
})

export const profileCapability = defineCapability({
  id: 'native.power.profile',
  tier: 1,
  rungs: ['T0'],
  args: profileArgs as never,
  dry_run: true,
  idempotency_key: 'native.power.profile',
  tier_escalation: [],
})

export const batteryCapability = defineCapability({
  id: 'native.power.battery',
  tier: 0,
  rungs: ['T0'],
  args: batteryArgs as never,
  dry_run: false,
  idempotency_key: 'native.power.battery',
  tier_escalation: [],
})

export const resourcesCapability = defineCapability({
  id: 'native.diag.resources',
  tier: 0,
  rungs: ['T0'],
  args: resourceArgs as never,
  dry_run: false,
  idempotency_key: 'native.diag.resources',
  tier_escalation: [],
})

/** Helper methods the integrator adds to the Swift dispatch switch. */
export const POWER_HELPER_METHODS = ['power.transition', 'power.profile', 'power.battery', 'power.resources'] as const

const SAFE_NAME = /^[A-Za-z0-9._-]{1,32}$/
const PROFILE_UNDO = /^power\.profile:(low_power|balanced)$/

export interface PowerReading {
  profile: ProfileName
  privileged: boolean
  battery: {
    percent: number
    source: 'ac' | 'battery'
    charging: boolean
    minutes_remaining: number | null
    health: 'normal' | 'service' | 'unknown'
    cycles: number | null
  }
  consumers: readonly { name: string; watts: number }[]
  cpu_percent: number
  per_core: readonly number[]
  used_bytes: number
  cached_bytes: number
  free_bytes: number
  read_bytes_per_sec: number
  write_bytes_per_sec: number
  gpu_percent: number | null
  anomalies: readonly { name: string; cpu_percent: number; memory_bytes: number }[]
  /** Dropped before a result is built. Sampler text can carry secrets. */
  raw?: string
}

type HostResult<T> = { ok: true; value: T } | { ok: false; code: ErrorCode }

/**
 * Seam for tests and the helper. `applyTransition` and `setProfile` return ok
 * only when the host itself confirmed the change. The default host never does.
 */
export interface PowerHost {
  read(): Promise<HostResult<PowerReading>>
  setProfile(profile: ProfileName): Promise<HostResult<true>>
  applyTransition(action: LiveAction, force: boolean): Promise<HostResult<true>>
}

export interface PowerDeps {
  host?: PowerHost
  now?: () => number
  logger?: Logger
}

const disconnected: PowerHost = {
  async read() {
    return { ok: false, code: 'E_UNSUPPORTED' }
  },
  async setProfile() {
    return { ok: false, code: 'E_UNSUPPORTED' }
  },
  async applyTransition() {
    return { ok: false, code: 'E_UNSUPPORTED' }
  },
}

function failed(dryRun: boolean, code: ErrorCode, explanation: string): ToolResultBody {
  return {
    ok: false,
    dry_run: dryRun,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the call failed before a reversible change was committed',
    error: { code, explanation },
  }
}

function done(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  undo: { handle: string } | { reason: string },
): ToolResultBody {
  if ('handle' in undo) {
    return { ok: true, dry_run: dryRun, before, after, undo_handle: undo.handle }
  }
  return {
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: undo.reason,
  }
}

function badArgs(dryRun: boolean): ToolResultBody {
  return failed(dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
}

function hostFailure(dryRun: boolean, code: ErrorCode): ToolResultBody {
  const explanation =
    code === 'E_DENIED'
      ? 'permission was refused'
      : code === 'E_TIMEOUT'
        ? 'the deadline elapsed before the helper responded'
        : code === 'E_PARTIAL'
          ? 'the helper returned a partial result'
          : 'the power helper cannot do that'
  return failed(dryRun, code, explanation)
}

function parseFixed<T>(schema: { safeParse(input: unknown): { success: true; data: T } | { success: false } }, input: unknown): T {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw new Error('arguments do not match the schema')
  return parsed.data
}

function schemaOf(schema: object): Record<string, unknown> {
  const candidate = schema as { toJSONSchema?: () => unknown }
  if (typeof candidate.toJSONSchema !== 'function') return { type: 'object' }
  const value = candidate.toJSONSchema()
  if (typeof value === 'object' && value !== null) return value as Record<string, unknown>
  return { type: 'object' }
}

function safeName(name: string): string {
  if (!SAFE_NAME.test(name) || name.includes('sk-')) return 'process'
  return name
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

function percent(value: number): number | undefined {
  if (!Number.isFinite(value) || value < 0 || value > 100) return undefined
  return round1(value)
}

function whole(value: number, max = Number.MAX_SAFE_INTEGER): number | undefined {
  if (!Number.isInteger(value) || value < 0 || value > max) return undefined
  return value
}

function cloneResult(result: ToolResultBody): ToolResultBody {
  return structuredClone(result)
}

interface ScheduleAfter {
  action: LiveAction
  force: boolean
  mechanism: 'harness_scheduler'
  delay_seconds?: number
  run_at?: string
  at?: string
  after_pid?: number
}

function scheduleAfter(action: LiveAction, force: boolean, when: z.infer<typeof whenSchema>, now: number): ScheduleAfter | undefined {
  const base = { action, force, mechanism: 'harness_scheduler' as const }
  if (when.kind === 'delay') {
    return { ...base, delay_seconds: when.seconds, run_at: new Date(now + when.seconds * 1000).toISOString() }
  }
  if (when.kind === 'at') return { ...base, at: when.at }
  if (when.kind === 'after_exit') return { ...base, after_pid: when.pid }
  return undefined
}

interface BatterySummary {
  percent: number
  source: 'ac' | 'battery'
  charging: boolean
  minutes_remaining: number | null
  health: 'normal' | 'service' | 'unknown'
  cycles: number | null
  consumers?: { name: string; watts: number }[]
}

function summarizeBattery(reading: PowerReading, includeProcesses: boolean): BatterySummary | undefined {
  const level = percent(reading.battery.percent)
  const minutes =
    reading.battery.minutes_remaining === null ? null : whole(reading.battery.minutes_remaining, 100_000)
  const cycles = reading.battery.cycles === null ? null : whole(reading.battery.cycles, 100_000)
  if (level === undefined || minutes === undefined || cycles === undefined) return undefined
  if (reading.battery.source !== 'ac' && reading.battery.source !== 'battery') return undefined
  if (reading.battery.health !== 'normal' && reading.battery.health !== 'service' && reading.battery.health !== 'unknown') {
    return undefined
  }
  if (typeof reading.battery.charging !== 'boolean') return undefined
  const summary: BatterySummary = {
    percent: level,
    source: reading.battery.source,
    charging: reading.battery.charging,
    minutes_remaining: minutes,
    health: reading.battery.health,
    cycles,
  }
  if (!includeProcesses) return summary
  const consumers = []
  for (const item of reading.consumers.slice(0, 5)) {
    const watts = item.watts
    if (!Number.isFinite(watts) || watts < 0 || watts > 100_000) return undefined
    consumers.push({ name: safeName(item.name), watts: round1(watts) })
  }
  summary.consumers = consumers
  return summary
}

interface ResourceSummary {
  cpu_percent: number
  per_core: number[]
  memory: { used_bytes: number; cached_bytes: number; free_bytes: number }
  disk: { read_bytes_per_sec: number; write_bytes_per_sec: number }
  gpu_percent: number | null
  anomalies: { name: string; cpu_percent: number; memory_bytes: number }[]
}

function summarizeResources(reading: PowerReading, limit: number): ResourceSummary | undefined {
  const cpu = percent(reading.cpu_percent)
  const used = whole(reading.used_bytes)
  const cached = whole(reading.cached_bytes)
  const free = whole(reading.free_bytes)
  const read = whole(reading.read_bytes_per_sec)
  const write = whole(reading.write_bytes_per_sec)
  if (cpu === undefined || used === undefined || cached === undefined || free === undefined || read === undefined || write === undefined) {
    return undefined
  }
  const perCore: number[] = []
  for (const core of reading.per_core.slice(0, 32)) {
    const value = percent(core)
    if (value === undefined) return undefined
    perCore.push(value)
  }
  let gpu: number | null
  if (reading.gpu_percent === null) gpu = null
  else {
    const value = percent(reading.gpu_percent)
    if (value === undefined) return undefined
    gpu = value
  }
  const anomalies = []
  for (const item of reading.anomalies.slice(0, limit)) {
    const itemCpu = percent(item.cpu_percent)
    const memory = whole(item.memory_bytes)
    if (itemCpu === undefined || memory === undefined) return undefined
    anomalies.push({ name: safeName(item.name), cpu_percent: itemCpu, memory_bytes: memory })
  }
  return {
    cpu_percent: cpu,
    per_core: perCore,
    memory: { used_bytes: used, cached_bytes: cached, free_bytes: free },
    disk: { read_bytes_per_sec: read, write_bytes_per_sec: write },
    gpu_percent: gpu,
    anomalies,
  }
}

function isLiveAction(action: string): action is LiveAction {
  return (LIVE_ACTIONS as readonly string[]).includes(action)
}

function bind(
  id: string,
  description: string,
  capability: { tier: 0 | 1 | 2 | 3; rungs: readonly ('T0' | 'T1' | 'T2' | 'T3' | 'T4' | 'T5')[]; dry_run: boolean; idempotency_key?: string; tier_escalation: readonly { trigger: 'glob_delete' | 'path_outside_root' | 'git_force_push' | 'external_recipient' | 'docker_prune' | 'prod_cloud_profile'; raise_to: 0 | 1 | 2 | 3 }[] },
  args: { safeParse(input: unknown): { success: true; data: unknown } | { success: false }; toJSONSchema?: () => unknown },
  run: NativeOsTool['run'],
): NativeOsTool {
  return defineTool({
    id,
    description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? id,
    tier_escalation: capability.tier_escalation,
    args: {
      parse: (input) => parseFixed(args, input),
      toJSONSchema: () => schemaOf(args),
    },
    run,
  })
}

export function createPowerTools(deps?: PowerDeps): NativeOsTool[] {
  const host = deps?.host ?? disconnected
  const now = deps?.now ?? Date.now
  const logger = deps?.logger ?? createLogger()
  const replay = new Map<string, ToolResultBody>()

  function remember(key: string | undefined, result: ToolResultBody): ToolResultBody {
    if (key) replay.set(key, cloneResult(result))
    return cloneResult(result)
  }

  function recalled(key: string | undefined): ToolResultBody | undefined {
    if (!key) return undefined
    const stored = replay.get(key)
    return stored ? cloneResult(stored) : undefined
  }

  async function runTransition(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
    const dryRun = ctx.dryRun
    if (ctx.signal?.aborted) return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the helper responded')
    const parsed = transitionArgs.safeParse(input)
    if (!parsed.success) return badArgs(dryRun)
    const args = parsed.data
    if (args.action === 'hibernate') {
      logger.error('native.power.transition', { code: 'E_UNSUPPORTED' })
      return failed(dryRun, 'E_UNSUPPORTED', 'macOS has no separate hibernate transition')
    }
    if (!isLiveAction(args.action)) return badArgs(dryRun)
    const action = args.action
    const force = args.force ?? false
    const when = args.when ?? { kind: 'now' as const }
    // The harness scheduler owns the wait. This package cannot import it, and
    // it must not block the process or build a shell delay.
    if (when.kind !== 'now') {
      if (!dryRun && args.confirmed !== true) {
        logger.error('native.power.transition', { code: 'E_DENIED' })
        return failed(dryRun, 'E_DENIED', 'tier 3 requires confirmation')
      }
      if (!dryRun && !ctx.idempotencyKey) return failed(dryRun, 'E_DENIED', 'an idempotency key is required')
      if (!dryRun) {
        const prior = recalled(ctx.idempotencyKey)
        if (prior) return prior
      }
      const after = scheduleAfter(action, force, when, now())
      if (!after) return badArgs(dryRun)
      const reason = dryRun
        ? 'dry run applies nothing'
        : 'the harness scheduler owns cancellation of a timed power transition'
      const result = done(dryRun, null, after, { reason })
      logger.info('native.power.transition', { action, dry_run: dryRun })
      if (!dryRun) return remember(ctx.idempotencyKey, result)
      return result
    }
    if (dryRun) {
      logger.info('native.power.transition', { action, dry_run: true })
      return done(true, null, { action, force, mechanism: 'preview' }, { reason: 'dry run applies nothing' })
    }
    if (args.confirmed !== true) {
      logger.error('native.power.transition', { code: 'E_DENIED' })
      return failed(dryRun, 'E_DENIED', 'tier 3 requires confirmation')
    }
    if (!ctx.idempotencyKey) return failed(dryRun, 'E_DENIED', 'an idempotency key is required')
    const prior = recalled(ctx.idempotencyKey)
    if (prior) return prior
    const applied = await host.applyTransition(action, force)
    if (!applied.ok) {
      logger.error('native.power.transition', { code: applied.code })
      return hostFailure(dryRun, applied.code)
    }
    logger.info('native.power.transition', { action, dry_run: false })
    return remember(
      ctx.idempotencyKey,
      done(false, null, { action, force, mechanism: 'helper', applied: true }, { reason: 'a power transition cannot be undone by the tool' }),
    )
  }

  async function runProfile(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
    const dryRun = ctx.dryRun
    if (ctx.signal?.aborted) return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the helper responded')
    const parsed = profileArgs.safeParse(input)
    if (!parsed.success) return badArgs(dryRun)
    const args = parsed.data
    if (args.profile === 'high_performance') {
      logger.error('native.power.profile', { code: 'E_UNSUPPORTED' })
      return failed(dryRun, 'E_UNSUPPORTED', 'macOS exposes Low Power Mode and the balanced default, not a High Performance profile')
    }
    let target: ProfileName
    if (args.undo_handle !== undefined) {
      const restored = PROFILE_UNDO.exec(args.undo_handle)?.[1]
      if (restored !== 'low_power' && restored !== 'balanced') {
        logger.error('native.power.profile', { code: 'E_UNSUPPORTED' })
        return failed(dryRun, 'E_UNSUPPORTED', 'undo handle is not a power profile')
      }
      target = restored
    } else if (args.profile === 'low_power' || args.profile === 'balanced') {
      target = args.profile
    } else {
      return badArgs(dryRun)
    }
    const current = await host.read()
    if (!current.ok) {
      logger.error('native.power.profile', { code: current.code })
      return hostFailure(dryRun, current.code)
    }
    if (current.value.profile !== 'low_power' && current.value.profile !== 'balanced') {
      return failed(dryRun, 'E_UNSUPPORTED', 'power profile reading was not a summary')
    }
    const before = { profile: current.value.profile }
    const after = { profile: target }
    if (dryRun) {
      logger.info('native.power.profile', { dry_run: true })
      return done(true, before, after, { reason: 'dry run applies nothing' })
    }
    if (!ctx.idempotencyKey) return failed(dryRun, 'E_DENIED', 'an idempotency key is required')
    const prior = recalled(ctx.idempotencyKey)
    if (prior) return prior
    const wrote = await host.setProfile(target)
    if (!wrote.ok) {
      logger.error('native.power.profile', { code: wrote.code })
      return hostFailure(dryRun, wrote.code)
    }
    logger.info('native.power.profile', { dry_run: false })
    return remember(ctx.idempotencyKey, done(false, before, after, { handle: `power.profile:${before.profile}` }))
  }

  async function runBattery(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
    const dryRun = ctx.dryRun
    if (ctx.signal?.aborted) return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the helper responded')
    const parsed = batteryArgs.safeParse(input)
    if (!parsed.success) return badArgs(dryRun)
    const include = parsed.data.include_processes === true
    const current = await host.read()
    if (!current.ok) {
      logger.error('native.power.battery', { code: current.code })
      return hostFailure(dryRun, current.code)
    }
    if (include && current.value.privileged !== true) {
      logger.error('native.power.battery', { code: 'E_DENIED' })
      return failed(dryRun, 'E_DENIED', 'per-process energy needs a privileged reading')
    }
    const summary = summarizeBattery(current.value, include)
    if (!summary) {
      logger.error('native.power.battery', { code: 'E_UNSUPPORTED' })
      return failed(dryRun, 'E_UNSUPPORTED', 'battery reading was not a summary')
    }
    logger.info('native.power.battery', { dry_run: dryRun })
    return done(dryRun, summary, summary, { reason: 'a battery read changes nothing' })
  }

  async function runResources(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
    const dryRun = ctx.dryRun
    if (ctx.signal?.aborted) return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the helper responded')
    const parsed = resourceArgs.safeParse(input)
    if (!parsed.success) return badArgs(dryRun)
    const current = await host.read()
    if (!current.ok) {
      logger.error('native.diag.resources', { code: current.code })
      return hostFailure(dryRun, current.code)
    }
    const summary = summarizeResources(current.value, parsed.data.anomaly_limit ?? 5)
    if (!summary) {
      logger.error('native.diag.resources', { code: 'E_UNSUPPORTED' })
      return failed(dryRun, 'E_UNSUPPORTED', 'metrics were not a summary')
    }
    logger.info('native.diag.resources', { dry_run: dryRun })
    return done(dryRun, summary, summary, { reason: 'a diagnostics read changes nothing' })
  }

  return [
    bind(
      transitionCapability.id,
      'Sleep, restart, or shut down. Timed and conditional requests are handed to the harness scheduler. Every action stays at tier 3.',
      transitionCapability,
      transitionArgs,
      runTransition,
    ),
    bind(
      profileCapability.id,
      'Switch between Low Power Mode and the balanced default. High Performance is not a macOS profile.',
      profileCapability,
      profileArgs,
      runProfile,
    ),
    bind(
      batteryCapability.id,
      'Summarize charge, power source, and remaining time. Process energy is included only from a privileged reading.',
      batteryCapability,
      batteryArgs,
      runBattery,
    ),
    bind(
      resourcesCapability.id,
      'Summarize CPU, memory, disk, and GPU load. Raw sampler output is not returned.',
      resourcesCapability,
      resourceArgs,
      runResources,
    ),
  ]
}

export function register(server: NativeOsServer): void {
  for (const tool of createPowerTools()) server.add(tool)
}
