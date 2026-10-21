import { spawn } from 'node:child_process'
import type { HelperSession, HelperToolResult } from '../bridge.js'
import { liveHelperSession } from '../helper-session.js'
import type { NativeOsServer, NativeOsTool } from '../registry.js'

type ErrorCode = 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' | 'E_PARTIAL'

interface ToolResultBody {
  ok: boolean
  dry_run: boolean
  before: unknown
  after: unknown
  undo_handle: string | null
  undo_unavailable_reason?: string
  error?: { code: ErrorCode; explanation: string }
}

interface ToolContext {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

interface Logger {
  info(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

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

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/

type When =
  | { kind: 'now' }
  | { kind: 'delay'; seconds: number }
  | { kind: 'at'; at: string }
  | { kind: 'after_exit'; pid: number }

interface TransitionInput {
  action: 'sleep' | 'restart' | 'shutdown' | 'hibernate'
  force: boolean
  confirmed: boolean
  when: When
}

interface ProfileInput {
  profile?: 'low_power' | 'balanced' | 'high_performance'
  undo_handle?: string
}

interface BatteryInput {
  include_processes: boolean
}

interface ResourceInput {
  anomaly_limit: number
}

const transitionSchema = {
  type: 'object',
  properties: {
    action: { enum: ['sleep', 'restart', 'shutdown', 'hibernate'] },
    force: { type: 'boolean' },
    confirmed: { type: 'boolean' },
    when: { type: 'object' },
  },
  required: ['action'],
}

const profileSchema = { type: 'object' }
const batterySchema = { type: 'object' }
const resourceSchema = { type: 'object' }

export const transitionCapability = {
  id: 'native.power.transition',
  tier: TRANSITION_TIER,
  rungs: ['T0'] as const,
  dry_run: true,
  idempotency_key: 'native.power.transition',
  tier_escalation: [] as const,
}

export const profileCapability = {
  id: 'native.power.profile',
  tier: 1 as const,
  rungs: ['T0'] as const,
  dry_run: true,
  idempotency_key: 'native.power.profile',
  tier_escalation: [] as const,
}

export const batteryCapability = {
  id: 'native.power.battery',
  tier: 0 as const,
  rungs: ['T0'] as const,
  dry_run: false,
  idempotency_key: 'native.power.battery',
  tier_escalation: [] as const,
}

export const resourcesCapability = {
  id: 'native.diag.resources',
  tier: 0 as const,
  rungs: ['T0'] as const,
  dry_run: false,
  idempotency_key: 'native.diag.resources',
  tier_escalation: [] as const,
}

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
 * only when the host itself confirmed the change. Tests pass a fake host.
 * The default host runs the real utilities.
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

export interface CommandResult {
  status: number
  stdout: string
}

export type CommandRunner = (argv: readonly string[]) => Promise<CommandResult>

const OUTPUT_CAP = 200_000

export function transitionCommand(action: LiveAction): readonly string[] {
  if (action === 'sleep') return ['/usr/bin/pmset', 'sleepnow']
  if (action === 'restart') return ['/sbin/shutdown', '-r', 'now']
  return ['/sbin/shutdown', '-h', 'now']
}

export function profileCommand(profile: ProfileName): readonly string[] {
  return ['/usr/bin/pmset', '-a', 'lowpowermode', profile === 'low_power' ? '1' : '0']
}

export async function spawnCommand(argv: readonly string[]): Promise<CommandResult> {
  const binary = argv[0]
  if (!binary) return { status: 127, stdout: '' }
  return new Promise((resolve) => {
    const child = spawn(binary, argv.slice(1), { shell: false, stdio: ['ignore', 'pipe', 'ignore'] })
    const chunks: Buffer[] = []
    let size = 0
    let overflow = false
    let settled = false
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > OUTPUT_CAP) {
        overflow = true
        child.kill('SIGKILL')
        return
      }
      chunks.push(chunk)
    })
    const timer = setTimeout(() => child.kill('SIGKILL'), 8_000)
    timer.unref()
    const finish = (status: number, stdout: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status, stdout })
    }
    child.on('error', () => finish(127, ''))
    child.on('close', (code) => finish(overflow ? 127 : (code ?? 127), overflow ? '' : Buffer.concat(chunks).toString('utf8')))
  })
}

export function parseProfileMode(text: string): ProfileName | undefined {
  const match = text.match(/lowpowermode\s+([01])/)
  if (match) return match[1] === '1' ? 'low_power' : 'balanced'
  return text.trim().length > 0 ? 'balanced' : undefined
}

export function parseBatteryText(text: string, ioreg: string): PowerReading['battery'] | undefined {
  const percentMatch = text.match(/(\d+)%/)
  if (!percentMatch) return undefined
  const level = Number(percentMatch[1])
  if (!Number.isInteger(level) || level > 100) return undefined
  let source: 'ac' | 'battery'
  if (text.includes('Battery Power')) source = 'battery'
  else if (text.includes('AC Power')) source = 'ac'
  else return undefined
  const charging =
    !text.includes('discharging') && !text.includes('not charging') && (text.includes('charging') || text.includes('charged'))
  let minutes: number | null = null
  if (!text.includes('(no estimate)')) {
    const clock = text.match(/(\d+):(\d+)\s+remaining/)
    if (clock) minutes = Number(clock[1]) * 60 + Number(clock[2])
  }
  const cyclesMatch = ioreg.match(/"CycleCount"\s*=\s*(\d+)/)
  const maxMatch = ioreg.match(/"MaxCapacity"\s*=\s*(\d+)/)
  const designMatch = ioreg.match(/"DesignCapacity"\s*=\s*(\d+)/)
  const cycles = cyclesMatch ? Number(cyclesMatch[1]) : null
  let health: 'normal' | 'service' | 'unknown' = 'unknown'
  if (maxMatch && designMatch) {
    const max = Number(maxMatch[1])
    const design = Number(designMatch[1])
    if (design > 0) health = max / design < 0.8 ? 'service' : 'normal'
  }
  return { percent: level, source, charging, minutes_remaining: minutes, health, cycles }
}

function commandFailure(status: number): ErrorCode {
  return status === 127 ? 'E_UNSUPPORTED' : 'E_DENIED'
}

function pageCount(text: string, label: string): number | undefined {
  const match = text.match(new RegExp(`${label}:\\s+(\\d+)`))
  if (!match) return undefined
  return Number(match[1])
}

export function parseResourceText(vm: string, processes: string, ncpuText: string, disk: string): Omit<PowerReading, 'profile' | 'privileged' | 'battery' | 'consumers'> | undefined {
  const page = vm.match(/page size of (\d+) bytes/)
  const ncpu = Number(ncpuText.trim())
  if (!page || !Number.isInteger(ncpu) || ncpu < 1) return undefined
  const size = Number(page[1])
  const freePages = pageCount(vm, 'Pages free')
  const active = pageCount(vm, 'Pages active')
  const inactive = pageCount(vm, 'Pages inactive')
  const wired = pageCount(vm, 'Pages wired down')
  if (freePages === undefined || active === undefined || inactive === undefined || wired === undefined) return undefined
  const rows: { cpu: number; memory: number; name: string }[] = []
  for (const line of processes.split('\n')) {
    const match = line.match(/^\s*(\d+(?:\.\d+)?)\s+(\d+)\s+(\S.*?)\s*$/)
    if (!match) continue
    const cpu = Number(match[1])
    const rss = Number(match[2])
    if (!Number.isFinite(cpu) || !Number.isFinite(rss)) continue
    rows.push({ cpu: Math.min(100, cpu), memory: Math.round(rss * 1024), name: match[3] ?? 'process' })
  }
  const sum = rows.reduce((total, row) => total + row.cpu, 0)
  const dataLine = disk
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^\d/.test(line))
    .pop()
  const parts = dataLine?.split(/\s+/).map(Number) ?? []
  const mb = parts.length > 0 ? parts[parts.length - 1] : 0
  const read = Number.isFinite(mb) ? Math.round((mb ?? 0) * 1024 * 1024) : 0
  rows.sort((left, right) => right.cpu - left.cpu || left.name.localeCompare(right.name))
  return {
    cpu_percent: Math.min(100, round1(sum / ncpu)),
    per_core: [],
    used_bytes: (active + wired) * size,
    cached_bytes: inactive * size,
    free_bytes: freePages * size,
    read_bytes_per_sec: read,
    write_bytes_per_sec: 0,
    gpu_percent: null,
    anomalies: rows.slice(0, 5).map((row) => ({ name: row.name, cpu_percent: row.cpu, memory_bytes: row.memory })),
  }
}

export function createLiveHost(run: CommandRunner = spawnCommand): PowerHost {
  return {
    async read() {
      const [settings, batt, ioreg, vm, processes, ncpu, disk] = await Promise.all([
        run(['/usr/bin/pmset', '-g']),
        run(['/usr/bin/pmset', '-g', 'batt']),
        run(['/usr/sbin/ioreg', '-rn', 'AppleSmartBattery']),
        run(['/usr/bin/vm_stat']),
        run(['/bin/ps', '-axc', '-o', 'pcpu=,rss=,comm=']),
        run(['/usr/sbin/sysctl', '-n', 'hw.ncpu']),
        run(['/usr/sbin/iostat', '-d', '-c', '1']),
      ])
      if (settings.status !== 0 || batt.status !== 0 || vm.status !== 0 || processes.status !== 0 || ncpu.status !== 0) {
        return { ok: false, code: commandFailure(settings.status || batt.status || vm.status || processes.status || ncpu.status) }
      }
      const profile = parseProfileMode(settings.stdout)
      const battery = parseBatteryText(batt.stdout, ioreg.status === 0 ? ioreg.stdout : '')
      const resources = parseResourceText(vm.stdout, processes.stdout, ncpu.stdout, disk.status === 0 ? disk.stdout : '')
      if (!profile || !battery || !resources) return { ok: false, code: 'E_UNSUPPORTED' }
      return {
        ok: true,
        value: { profile, privileged: false, battery, consumers: [], ...resources },
      }
    },
    async setProfile(profile) {
      const result = await run(profileCommand(profile))
      if (result.status !== 0) return { ok: false, code: commandFailure(result.status) }
      return { ok: true, value: true }
    },
    async applyTransition(action) {
      const result = await run(transitionCommand(action))
      if (result.status !== 0) return { ok: false, code: commandFailure(result.status) }
      return { ok: true, value: true }
    },
  }
}

/**
 * Follows `OMNIS_MACOS_HELPER` on every call: set routes through the live helper session,
 * unset keeps the local command host that existed before T-106.
 */
export function defaultPowerHost(run: CommandRunner = spawnCommand): PowerHost {
  const local = createLiveHost(run)
  let bound: { session: HelperSession; host: PowerHost } | undefined
  function current(): PowerHost {
    const session = liveHelperSession()
    if (!session) return local
    if (bound?.session !== session) bound = { session, host: createHelperPowerHost(session) }
    return bound.host
  }
  return {
    read: () => current().read(),
    setProfile: (profile) => current().setProfile(profile),
    applyTransition: (action, force) => current().applyTransition(action, force),
  }
}

let powerRequest = 0

async function powerCall(
  session: HelperSession,
  method: (typeof POWER_HELPER_METHODS)[number],
  params: Record<string, string>,
  dryRun: boolean,
): Promise<HostResult<HelperToolResult>> {
  powerRequest += 1
  let result: HelperToolResult
  try {
    result = await session.call({ id: `power-${powerRequest}`, method, params, dry_run: dryRun })
  } catch {
    return { ok: false, code: 'E_UNSUPPORTED' }
  }
  if (!result.ok) return { ok: false, code: result.error?.code ?? 'E_UNSUPPORTED' }
  return { ok: true, value: result }
}

/** Reads battery, resources and profile through the helper's power.* methods. */
export function createHelperPowerHost(session: HelperSession): PowerHost {
  return {
    async read() {
      // Per-process energy needs a privileged reading. Ask once; a refusal means unprivileged.
      let privileged = true
      let battery = await powerCall(session, 'power.battery', { include_processes: 'true' }, true)
      if (!battery.ok && battery.code === 'E_DENIED') {
        privileged = false
        battery = await powerCall(session, 'power.battery', {}, true)
      }
      if (!battery.ok) return battery
      const resources = await powerCall(session, 'power.resources', {}, true)
      if (!resources.ok) return resources
      const profile = await powerCall(session, 'power.profile', {}, true)
      if (!profile.ok) return profile
      const reading = readingFromHelper(battery.value.after, resources.value.after, profile.value.after, privileged)
      if (!reading) return { ok: false, code: 'E_UNSUPPORTED' }
      return { ok: true, value: reading }
    },
    async setProfile(profile) {
      const wrote = await powerCall(session, 'power.profile', { profile }, false)
      if (!wrote.ok) return wrote
      return { ok: true, value: true }
    },
    async applyTransition(action, force) {
      const applied = await powerCall(
        session,
        'power.transition',
        { action, force: force ? 'true' : 'false', confirmed: 'true' },
        false,
      )
      if (!applied.ok) return applied
      return { ok: true, value: true }
    },
  }
}

function readingFromHelper(battery: unknown, resources: unknown, profile: unknown, privileged: boolean): PowerReading | undefined {
  if (!isRecord(battery) || !isRecord(resources) || !isRecord(profile)) return undefined
  const memory = resources.memory
  const disk = resources.disk
  if (!isRecord(memory) || !isRecord(disk)) return undefined
  if (profile.profile !== 'low_power' && profile.profile !== 'balanced') return undefined
  if (battery.source !== 'ac' && battery.source !== 'battery') return undefined
  if (battery.health !== 'normal' && battery.health !== 'service' && battery.health !== 'unknown') return undefined
  const numbers = [battery.percent, resources.cpu_percent, memory.used_bytes, memory.cached_bytes, memory.free_bytes, disk.read_bytes_per_sec, disk.write_bytes_per_sec]
  if (numbers.some((value) => typeof value !== 'number')) return undefined
  if (typeof battery.charging !== 'boolean') return undefined
  if (battery.minutes_remaining !== null && typeof battery.minutes_remaining !== 'number') return undefined
  if (battery.cycles !== null && typeof battery.cycles !== 'number') return undefined
  if (resources.gpu_percent !== null && typeof resources.gpu_percent !== 'number') return undefined
  if (!Array.isArray(resources.per_core) || !resources.per_core.every((value) => typeof value === 'number')) return undefined
  if (!Array.isArray(resources.anomalies)) return undefined
  const anomalies: PowerReading['anomalies'][number][] = []
  for (const item of resources.anomalies) {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.cpu_percent !== 'number' || typeof item.memory_bytes !== 'number') {
      return undefined
    }
    anomalies.push({ name: item.name, cpu_percent: item.cpu_percent, memory_bytes: item.memory_bytes })
  }
  const consumers: PowerReading['consumers'][number][] = []
  if (privileged) {
    if (!Array.isArray(battery.consumers)) return undefined
    for (const item of battery.consumers) {
      if (!isRecord(item) || typeof item.name !== 'string' || typeof item.watts !== 'number') return undefined
      consumers.push({ name: item.name, watts: item.watts })
    }
  }
  return {
    profile: profile.profile,
    privileged,
    battery: {
      percent: battery.percent as number,
      source: battery.source,
      charging: battery.charging,
      minutes_remaining: battery.minutes_remaining as number | null,
      health: battery.health,
      cycles: battery.cycles as number | null,
    },
    consumers,
    cpu_percent: resources.cpu_percent as number,
    per_core: resources.per_core as number[],
    used_bytes: memory.used_bytes as number,
    cached_bytes: memory.cached_bytes as number,
    free_bytes: memory.free_bytes as number,
    read_bytes_per_sec: disk.read_bytes_per_sec as number,
    write_bytes_per_sec: disk.write_bytes_per_sec as number,
    gpu_percent: resources.gpu_percent as number | null,
    anomalies,
  }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseWhen(value: unknown): When | undefined {
  if (!isRecord(value) || typeof value.kind !== 'string') return undefined
  if (value.kind === 'now') return { kind: 'now' }
  if (value.kind === 'delay') {
    if (typeof value.seconds !== 'number' || !Number.isInteger(value.seconds) || value.seconds < 1 || value.seconds > 604_800) return undefined
    return { kind: 'delay', seconds: value.seconds }
  }
  if (value.kind === 'at') {
    if (typeof value.at !== 'string' || !ISO_TIME.test(value.at)) return undefined
    return { kind: 'at', at: value.at }
  }
  if (value.kind === 'after_exit') {
    if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid < 1 || value.pid > 2_147_483_647) return undefined
    return { kind: 'after_exit', pid: value.pid }
  }
  return undefined
}

function parseTransition(input: unknown): TransitionInput | undefined {
  if (!isRecord(input)) return undefined
  const action = input.action
  if (action !== 'sleep' && action !== 'restart' && action !== 'shutdown' && action !== 'hibernate') return undefined
  if (input.force !== undefined && typeof input.force !== 'boolean') return undefined
  if (input.confirmed !== undefined && typeof input.confirmed !== 'boolean') return undefined
  const when = input.when === undefined ? { kind: 'now' as const } : parseWhen(input.when)
  if (!when) return undefined
  return { action, force: input.force === true, confirmed: input.confirmed === true, when }
}

function parseProfile(input: unknown): ProfileInput | undefined {
  if (!isRecord(input)) return undefined
  const hasProfile = input.profile !== undefined
  const hasUndo = input.undo_handle !== undefined
  if (hasProfile === hasUndo) return undefined
  if (hasUndo) {
    if (typeof input.undo_handle !== 'string' || input.undo_handle.length < 1 || input.undo_handle.length > 64) return undefined
    return { undo_handle: input.undo_handle }
  }
  if (input.profile !== 'low_power' && input.profile !== 'balanced' && input.profile !== 'high_performance') return undefined
  return { profile: input.profile }
}

function parseBattery(input: unknown): BatteryInput | undefined {
  if (!isRecord(input)) return undefined
  if (input.include_processes !== undefined && typeof input.include_processes !== 'boolean') return undefined
  return { include_processes: input.include_processes === true }
}

function parseResources(input: unknown): ResourceInput | undefined {
  if (!isRecord(input)) return undefined
  if (input.anomaly_limit === undefined) return { anomaly_limit: 5 }
  if (typeof input.anomaly_limit !== 'number' || !Number.isInteger(input.anomaly_limit) || input.anomaly_limit < 1 || input.anomaly_limit > 5) {
    return undefined
  }
  return { anomaly_limit: input.anomaly_limit }
}

function safeName(name: string): string {
  if (!SAFE_NAME.test(name) || name.includes('sk-') || name.includes('RAW_') || name.includes('VM_STAT')) return 'process'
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

function scheduleAfter(action: LiveAction, force: boolean, when: When, now: number): ScheduleAfter | undefined {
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
  capability: { tier: 0 | 1 | 2 | 3; rungs: readonly string[]; dry_run: boolean; idempotency_key: string; tier_escalation: readonly { trigger: string; raise_to: number }[] },
  parse: (input: unknown) => unknown,
  schema: Record<string, unknown>,
  run: NativeOsTool['run'],
): NativeOsTool {
  return {
    id,
    description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key,
    tier_escalation: capability.tier_escalation,
    args: {
      parse: (input) => {
        const value = parse(input)
        if (value === undefined) throw new Error('arguments do not match the schema')
        return value
      },
      toJSONSchema: () => schema,
    },
    run,
  }
}

export function createPowerTools(deps?: PowerDeps): NativeOsTool[] {
  const host = deps?.host ?? defaultPowerHost()
  const now = deps?.now ?? Date.now
  const logger = deps?.logger ?? { info() {}, error() {} }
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
    const args = parseTransition(input)
    if (!args) return badArgs(dryRun)
    if (args.action === 'hibernate') {
      logger.error('native.power.transition', { code: 'E_UNSUPPORTED' })
      return failed(dryRun, 'E_UNSUPPORTED', 'macOS has no separate hibernate transition')
    }
    if (!isLiveAction(args.action)) return badArgs(dryRun)
    const action = args.action
    const force = args.force
    const when = args.when
    // The harness scheduler owns the wait. This package cannot import it, and
    // it must not block the process or build a shell delay.
    if (when.kind !== 'now') {
      if (!dryRun && !args.confirmed) {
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
    if (!args.confirmed) {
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
    const args = parseProfile(input)
    if (!args) return badArgs(dryRun)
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
    const args = parseBattery(input)
    if (!args) return badArgs(dryRun)
    const include = args.include_processes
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
    const parsed = parseResources(input)
    if (!parsed) return badArgs(dryRun)
    const current = await host.read()
    if (!current.ok) {
      logger.error('native.diag.resources', { code: current.code })
      return hostFailure(dryRun, current.code)
    }
    const summary = summarizeResources(current.value, parsed.anomaly_limit)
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
      parseTransition,
      transitionSchema,
      runTransition,
    ),
    bind(
      profileCapability.id,
      'Switch between Low Power Mode and the balanced default. High Performance is not a macOS profile.',
      profileCapability,
      parseProfile,
      profileSchema,
      runProfile,
    ),
    bind(
      batteryCapability.id,
      'Summarize charge, power source, and remaining time. Process energy is included only from a privileged reading.',
      batteryCapability,
      parseBattery,
      batterySchema,
      runBattery,
    ),
    bind(
      resourcesCapability.id,
      'Summarize CPU, memory, disk, and GPU load. Raw sampler output is not returned.',
      resourcesCapability,
      parseResources,
      resourceSchema,
      runResources,
    ),
  ]
}

export function register(server: NativeOsServer): void {
  for (const tool of createPowerTools()) server.add(tool)
}
