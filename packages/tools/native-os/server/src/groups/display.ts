import type { HelperSession, HelperToolResult } from '../bridge.js'
import { currentPlatform } from '@omnis/shared/platform'
import { isGateReason, liveHelperSession } from '../helper-session.js'
import type { NativeOsServer, NativeOsTool, NativeOsToolResult } from '../registry.js'

/**
 * Display capabilities for UC-SYS-001…003.
 *
 * `register` adds every display capability (brightness, Night Shift, mode) to
 * the server, backed by the unconfigured host until a helper session is wired
 * in. Tests and the real wiring use `addDisplayCapabilities` with their own
 * host.
 *
 * Tiers stay the constants below. No argument is consulted, so none can lower
 * one. None of the closed escalation triggers apply to a display change.
 * Resolution stays tier 1 because the 15s revert and the undo handle put the
 * previous mode back; it is not a tier-3 destroy.
 *
 * T4 is declared for brightness and Night Shift (accessibility fallback). This
 * process does not invent a successful T4 result: a T0 failure is
 * E_UNSUPPORTED, and the executor is what climbs rungs.
 */

type ErrorCode = NonNullable<NativeOsToolResult['error']>['code']
type ToolCtx = {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

export type DisplayTarget = 'builtin' | 'external'
export type Rotation = 0 | 90 | 180 | 270
export type Arrangement = 'extend' | 'mirror' | 'secondary_only'
export type NightSchedule = 'off' | 'sunset' | 'custom'

export interface BrightnessState {
  target: DisplayTarget
  percent: number
}

export interface NightShiftState {
  enabled: boolean
  kelvin: number | null
  schedule: NightSchedule
  schedule_start: string | null
  schedule_end: string | null
}

export interface ModeGeometry {
  width: number
  height: number
  refresh_hz: number
  rotation: Rotation
  arrangement: Arrangement
}

export interface ModeState extends ModeGeometry {
  target: DisplayTarget
  available: readonly ModeOption[]
}

export interface ModeOption {
  width: number
  height: number
  refresh_hz: number
  rotation: Rotation
}

export type DisplayLimitation =
  | 'ddc'
  | 'kelvin'
  | 'mode'
  | 'spaces'
  | 'denied'
  | 'timeout'
  | 'unconfigured'
  | 'unavailable'
  | 'rejected'
  | 'contract'

export type DisplayValue<T> = { ok: true; state: T } | { ok: false; code: ErrorCode; limitation: DisplayLimitation }

export interface DisplayHost {
  readBrightness(input: { target: DisplayTarget; display_id?: string }): Promise<DisplayValue<BrightnessState>>
  setBrightness(input: { target: DisplayTarget; display_id?: string; percent: number }): Promise<DisplayValue<BrightnessState>>
  readNightShift(): Promise<DisplayValue<NightShiftState>>
  setNightShift(input: NightShiftState): Promise<DisplayValue<NightShiftState>>
  readMode(input: { target: DisplayTarget; display_id?: string }): Promise<DisplayValue<ModeState>>
  setMode(input: { target: DisplayTarget; display_id?: string; mode: ModeGeometry }): Promise<DisplayValue<ModeState>>
  revertMode(input: { target: DisplayTarget; display_id?: string; mode: ModeGeometry }): Promise<DisplayValue<ModeState>>
}

export interface DisplayClock {
  now(): number
  schedule(delayMs: number, run: () => Promise<void>): { cancel(): void }
}

interface BrightnessArgs {
  target: DisplayTarget
  display_id?: string
  percent?: number
  delta?: number
  undo_handle?: string
}

interface NightArgs {
  enabled?: boolean
  kelvin?: number
  schedule?: NightSchedule
  schedule_start?: string
  schedule_end?: string
  undo_handle?: string
}

interface ModeArgs {
  target: DisplayTarget
  display_id?: string
  width?: number
  height?: number
  refresh_hz?: number
  rotation?: Rotation
  arrangement?: Arrangement
  confirmed?: boolean
  spaces?: true
  undo_handle?: string
}

interface UndoRecord {
  kind: 'brightness' | 'night_shift' | 'mode'
  target?: DisplayTarget
  display_id?: string
  percent?: number
  night?: NightShiftState
  mode?: ModeGeometry
}

interface PendingMode {
  handle: string
  before: ModeGeometry
  cancel: () => void
}

interface CachedCall {
  argsJson: string
  result: NativeOsToolResult
}

/** A bad mode must not stick if the user never confirms they can still see the screen. */
export const MODE_REVERT_MS = 15_000

export const DISPLAY_HELPER_METHODS = [
  'display.brightness.read',
  'display.brightness.set',
  'display.night_shift.read',
  'display.night_shift.set',
  'display.mode.read',
  'display.mode.set',
  'display.mode.revert',
] as const

const SCHEMA = 'arguments do not match the schema'
const DDC = 'DDC/CI is not supported by this external monitor or dock'
const KELVIN = 'Kelvin granularity is not exposed by CoreBrightness'
const SPACES = 'Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C.'
const MODE_MISSING = 'the requested resolution, refresh rate, or rotation is not available on this display'
const BRIGHTNESS_DENIED = 'display brightness change was denied'
const NIGHT_DENIED = 'Night Shift change was denied'
const MODE_DENIED = 'display mode change was denied'
const TIMEOUT = 'the deadline elapsed before the display change was confirmed'
const UNCONFIGURED = 'the display helper is not configured'
const REJECTED = 'the display helper rejected the request'
const OS_LABEL = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' } as const
const UNAVAILABLE = Object.values(OS_LABEL).map((name) => `this display feature is not available on ${name}`)
const CONTRACT = 'the display helper response does not match the contract'
const NEEDS_KEY = 'a mutation requires an idempotency key on the call'
const KEY_REUSED = 'idempotency key was already used with different arguments'
const UNKNOWN_UNDO = 'the undo handle is unknown'
const NOT_WAITING = 'that mode change is no longer waiting for confirmation'
const READ_REASON = 'a read changes nothing'
const DRY_REASON = 'dry run applies nothing'
const NOT_APPLIED = 'the change was not applied'
const BRIGHTNESS_SAME = 'the brightness was already at the requested value'
const NIGHT_SAME = 'Night Shift was already in the requested state'
const MODE_SAME = 'the display mode was already in the requested state'

const EXPLANATIONS = new Set<string>([
  SCHEMA,
  DDC,
  KELVIN,
  SPACES,
  MODE_MISSING,
  BRIGHTNESS_DENIED,
  NIGHT_DENIED,
  MODE_DENIED,
  TIMEOUT,
  UNCONFIGURED,
  REJECTED,
  ...UNAVAILABLE,
  CONTRACT,
  NEEDS_KEY,
  KEY_REUSED,
  UNKNOWN_UNDO,
  NOT_WAITING,
])

const undoRecords = new Map<string, UndoRecord>()
const pendingModes = new Map<string, PendingMode>()
const idempotency = new Map<string, CachedCall>()
let sequence = 0

class SchemaError extends Error {
  constructor() {
    super(SCHEMA)
    this.name = 'SchemaError'
  }
}

/** Fixed phrases only. Helper text is not an explanation: it can carry a path or a token. */
function say(text: string): string {
  return EXPLANATIONS.has(text) ? text : REJECTED
}

function failed(dryRun: boolean, code: ErrorCode, explanation: string, before: unknown = null): NativeOsToolResult {
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: NOT_APPLIED,
    error: { code, explanation: say(explanation) },
  }
}

function preview(before: unknown, after: unknown): NativeOsToolResult {
  return {
    ok: true,
    dry_run: true,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: DRY_REASON,
  }
}

function applied(before: unknown, after: unknown, undoHandle: string): NativeOsToolResult {
  return { ok: true, dry_run: false, before, after, undo_handle: undoHandle }
}

function unchanged(dryRun: boolean, state: unknown, reason: string): NativeOsToolResult {
  return {
    ok: true,
    dry_run: dryRun,
    before: state,
    after: state,
    undo_handle: null,
    undo_unavailable_reason: reason,
  }
}

function nextId(prefix: string): string {
  sequence += 1
  return `${prefix}_${sequence.toString(16)}`
}

export function resetDisplayRuntime(): void {
  for (const pending of pendingModes.values()) pending.cancel()
  pendingModes.clear()
  undoRecords.clear()
  idempotency.clear()
  sequence = 0
}

export function systemDisplayClock(): DisplayClock {
  return {
    now: () => Date.now(),
    schedule(delayMs, run) {
      const timer = setTimeout(() => {
        void run().catch(() => {
          throw new Error('display mode revert failed')
        })
      }, delayMs)
      timer.unref()
      return { cancel: () => clearTimeout(timer) }
    },
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function isTarget(value: unknown): value is DisplayTarget {
  return value === 'builtin' || value === 'external'
}

function isPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
}

function isDelta(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -100 && value <= 100
}

function isKelvin(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 2700 && value <= 6500
}

function isRotation(value: unknown): value is Rotation {
  return value === 0 || value === 90 || value === 180 || value === 270
}

function isArrangement(value: unknown): value is Arrangement {
  return value === 'extend' || value === 'mirror' || value === 'secondary_only'
}

function isSchedule(value: unknown): value is NightSchedule {
  return value === 'off' || value === 'sunset' || value === 'custom'
}

function isClock(value: unknown): value is string {
  return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value)
}

function isHandle(value: unknown): value is string {
  return typeof value === 'string' && /^und_[A-Za-z0-9_-]{1,64}$/.test(value)
}

function isDisplayId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(value)
}

function isDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 16_384
}

function isRefresh(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 480
}

function optionalId(value: Record<string, unknown>, out: { display_id?: string }): void {
  if (value.display_id === undefined) return
  if (!isDisplayId(value.display_id)) throw new SchemaError()
  out.display_id = value.display_id
}

function parseBrightnessArgs(input: unknown): BrightnessArgs {
  if (!isRecord(input) || !onlyKeys(input, ['target', 'display_id', 'percent', 'delta', 'undo_handle'])) {
    throw new SchemaError()
  }
  if (!isTarget(input.target)) throw new SchemaError()
  const args: BrightnessArgs = { target: input.target }
  optionalId(input, args)
  if (input.percent !== undefined) {
    if (!isPercent(input.percent)) throw new SchemaError()
    args.percent = input.percent
  }
  if (input.delta !== undefined) {
    if (!isDelta(input.delta)) throw new SchemaError()
    args.delta = input.delta
  }
  if (input.undo_handle !== undefined) {
    if (!isHandle(input.undo_handle)) throw new SchemaError()
    args.undo_handle = input.undo_handle
  }
  const writes = [args.percent !== undefined, args.delta !== undefined, args.undo_handle !== undefined].filter(Boolean)
  if (writes.length > 1) throw new SchemaError()
  return args
}

function parseNightArgs(input: unknown): NightArgs {
  if (
    !isRecord(input) ||
    !onlyKeys(input, ['enabled', 'kelvin', 'schedule', 'schedule_start', 'schedule_end', 'undo_handle'])
  ) {
    throw new SchemaError()
  }
  const args: NightArgs = {}
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') throw new SchemaError()
    args.enabled = input.enabled
  }
  if (input.kelvin !== undefined) {
    if (!isKelvin(input.kelvin)) throw new SchemaError()
    args.kelvin = input.kelvin
  }
  if (input.schedule !== undefined) {
    if (!isSchedule(input.schedule)) throw new SchemaError()
    args.schedule = input.schedule
  }
  if (input.schedule_start !== undefined) {
    if (!isClock(input.schedule_start)) throw new SchemaError()
    args.schedule_start = input.schedule_start
  }
  if (input.schedule_end !== undefined) {
    if (!isClock(input.schedule_end)) throw new SchemaError()
    args.schedule_end = input.schedule_end
  }
  if (input.undo_handle !== undefined) {
    if (!isHandle(input.undo_handle)) throw new SchemaError()
    args.undo_handle = input.undo_handle
  }
  const scheduling = args.schedule !== undefined || args.schedule_start !== undefined || args.schedule_end !== undefined
  if (args.undo_handle !== undefined && (args.enabled !== undefined || args.kelvin !== undefined || scheduling)) {
    throw new SchemaError()
  }
  if (args.schedule === 'custom') {
    if (!args.schedule_start || !args.schedule_end) throw new SchemaError()
  } else if (args.schedule_start !== undefined || args.schedule_end !== undefined) {
    throw new SchemaError()
  }
  return args
}

function parseModeArgs(input: unknown): ModeArgs {
  if (
    !isRecord(input) ||
    !onlyKeys(input, [
      'target',
      'display_id',
      'width',
      'height',
      'refresh_hz',
      'rotation',
      'arrangement',
      'confirmed',
      'spaces',
      'undo_handle',
    ])
  ) {
    throw new SchemaError()
  }
  if (!isTarget(input.target)) throw new SchemaError()
  const args: ModeArgs = { target: input.target }
  optionalId(input, args)
  const geometry = [input.width !== undefined, input.height !== undefined, input.refresh_hz !== undefined]
  if (geometry.some(Boolean) && !geometry.every(Boolean)) throw new SchemaError()
  if (input.width !== undefined) {
    if (!isDimension(input.width) || !isDimension(input.height) || !isRefresh(input.refresh_hz)) throw new SchemaError()
    args.width = input.width
    args.height = input.height as number
    args.refresh_hz = input.refresh_hz as number
  }
  if (input.rotation !== undefined) {
    if (!isRotation(input.rotation)) throw new SchemaError()
    args.rotation = input.rotation
  }
  if (input.arrangement !== undefined) {
    if (!isArrangement(input.arrangement)) throw new SchemaError()
    args.arrangement = input.arrangement
  }
  if (input.confirmed !== undefined) {
    if (typeof input.confirmed !== 'boolean') throw new SchemaError()
    args.confirmed = input.confirmed
  }
  if (input.spaces !== undefined) {
    if (input.spaces !== true) throw new SchemaError()
    args.spaces = true
  }
  if (input.undo_handle !== undefined) {
    if (!isHandle(input.undo_handle)) throw new SchemaError()
    args.undo_handle = input.undo_handle
  }
  const changing = args.width !== undefined || args.rotation !== undefined || args.arrangement !== undefined
  if (args.undo_handle !== undefined && (changing || args.spaces === true)) throw new SchemaError()
  if (args.confirmed === true && args.undo_handle === undefined && !changing) throw new SchemaError()
  return args
}

function brightnessSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['target'],
    properties: {
      target: { type: 'string', enum: ['builtin', 'external'] },
      display_id: { type: 'string', minLength: 1, maxLength: 64 },
      percent: { type: 'integer', minimum: 0, maximum: 100 },
      delta: { type: 'integer', minimum: -100, maximum: 100 },
      undo_handle: { type: 'string' },
    },
  }
}

function nightSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      enabled: { type: 'boolean' },
      kelvin: { type: 'integer', minimum: 2700, maximum: 6500 },
      schedule: { type: 'string', enum: ['off', 'sunset', 'custom'] },
      schedule_start: { type: 'string' },
      schedule_end: { type: 'string' },
      undo_handle: { type: 'string' },
    },
  }
}

function modeSchema(): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['target'],
    properties: {
      target: { type: 'string', enum: ['builtin', 'external'] },
      display_id: { type: 'string' },
      width: { type: 'integer', minimum: 1, maximum: 16384 },
      height: { type: 'integer', minimum: 1, maximum: 16384 },
      refresh_hz: { type: 'integer', minimum: 1, maximum: 480 },
      rotation: { type: 'integer', enum: [0, 90, 180, 270] },
      arrangement: { type: 'string', enum: ['extend', 'mirror', 'secondary_only'] },
      confirmed: { type: 'boolean' },
      spaces: { type: 'boolean', const: true },
      undo_handle: { type: 'string' },
    },
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

async function withIdempotency(
  toolId: string,
  args: unknown,
  ctx: ToolCtx,
  requiresKey: boolean,
  execute: () => Promise<NativeOsToolResult>,
): Promise<NativeOsToolResult> {
  if (requiresKey && !ctx.dryRun && !ctx.idempotencyKey) return failed(false, 'E_UNSUPPORTED', NEEDS_KEY)
  const argsJson = canonical(args)
  const cacheKey = ctx.idempotencyKey ? `${toolId}\0${ctx.dryRun ? 'dry' : 'live'}\0${ctx.idempotencyKey}` : undefined
  if (cacheKey) {
    const cached = idempotency.get(cacheKey)
    if (cached) {
      if (cached.argsJson !== argsJson) return failed(ctx.dryRun, 'E_DENIED', KEY_REUSED)
      return structuredClone(cached.result)
    }
  }
  const result = await execute()
  if (cacheKey) idempotency.set(cacheKey, { argsJson, result: structuredClone(result) })
  return result
}

function aborted(ctx: ToolCtx): NativeOsToolResult | undefined {
  if (!ctx.signal?.aborted) return undefined
  return failed(ctx.dryRun, 'E_TIMEOUT', TIMEOUT)
}

function explain(kind: 'brightness' | 'night' | 'mode', limitation: DisplayLimitation): string {
  if (limitation === 'ddc') return DDC
  if (limitation === 'kelvin') return KELVIN
  if (limitation === 'mode') return MODE_MISSING
  if (limitation === 'spaces') return SPACES
  if (limitation === 'timeout') return TIMEOUT
  if (limitation === 'unconfigured') return UNCONFIGURED
  if (limitation === 'unavailable') return `this display feature is not available on ${OS_LABEL[currentPlatform().os]}`
  if (limitation === 'contract') return CONTRACT
  if (limitation === 'denied') {
    if (kind === 'brightness') return BRIGHTNESS_DENIED
    if (kind === 'night') return NIGHT_DENIED
    return MODE_DENIED
  }
  return REJECTED
}

function codeFor(limitation: DisplayLimitation): ErrorCode {
  if (limitation === 'denied') return 'E_DENIED'
  if (limitation === 'timeout') return 'E_TIMEOUT'
  return 'E_UNSUPPORTED'
}

function hostFailure(kind: 'brightness' | 'night' | 'mode', failure: Extract<DisplayValue<unknown>, { ok: false }>, dryRun: boolean, before: unknown = null): NativeOsToolResult {
  return failed(dryRun, codeFor(failure.limitation), explain(kind, failure.limitation), before)
}

function clampPercent(value: number): number {
  if (value < 0) return 0
  if (value > 100) return 100
  return value
}

function cloneNight(state: NightShiftState): NightShiftState {
  return { ...state }
}

function geometryOf(state: ModeGeometry): ModeGeometry {
  return {
    width: state.width,
    height: state.height,
    refresh_hz: state.refresh_hz,
    rotation: state.rotation,
    arrangement: state.arrangement,
  }
}

function sameGeometry(left: ModeGeometry, right: ModeGeometry): boolean {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.refresh_hz === right.refresh_hz &&
    left.rotation === right.rotation &&
    left.arrangement === right.arrangement
  )
}

function sameNight(left: NightShiftState, right: NightShiftState): boolean {
  return (
    left.enabled === right.enabled &&
    left.kelvin === right.kelvin &&
    left.schedule === right.schedule &&
    left.schedule_start === right.schedule_start &&
    left.schedule_end === right.schedule_end
  )
}

function modeListed(available: readonly ModeOption[], mode: ModeGeometry): boolean {
  return available.some(
    (item) =>
      item.width === mode.width &&
      item.height === mode.height &&
      item.refresh_hz === mode.refresh_hz &&
      item.rotation === mode.rotation,
  )
}

function targetKey(target: DisplayTarget, displayId: string | undefined): string {
  return displayId ? `${target}\0${displayId}` : target
}

function remember(record: UndoRecord): string {
  const handle = nextId('und')
  undoRecords.set(handle, record)
  return handle
}

async function runBrightness(host: DisplayHost, input: unknown, ctx: ToolCtx): Promise<NativeOsToolResult> {
  let args: BrightnessArgs
  try {
    args = parseBrightnessArgs(input)
  } catch (error) {
    if (error instanceof SchemaError) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
    throw error
  }
  const mutates = args.percent !== undefined || args.delta !== undefined || args.undo_handle !== undefined
  return withIdempotency('native.display.set_brightness', args, ctx, mutates, async () => {
    const stopped = aborted(ctx)
    if (stopped) return stopped
    if (args.undo_handle) {
      const record = undoRecords.get(args.undo_handle)
      if (!record || record.kind !== 'brightness' || record.percent === undefined || !record.target) {
        return failed(ctx.dryRun, 'E_UNSUPPORTED', UNKNOWN_UNDO)
      }
      const current = await host.readBrightness({ target: record.target, display_id: record.display_id })
      if (!current.ok) return hostFailure('brightness', current, ctx.dryRun)
      if (ctx.dryRun) return preview(current.state, { target: record.target, percent: record.percent })
      if (current.state.percent === record.percent) return unchanged(false, current.state, BRIGHTNESS_SAME)
      const written = await host.setBrightness({
        target: record.target,
        display_id: record.display_id,
        percent: record.percent,
      })
      if (!written.ok) return hostFailure('brightness', written, false, current.state)
      if (written.state.percent !== record.percent) return failed(false, 'E_UNSUPPORTED', CONTRACT, current.state)
      const handle = remember({
        kind: 'brightness',
        target: record.target,
        display_id: record.display_id,
        percent: current.state.percent,
      })
      return applied(current.state, written.state, handle)
    }
    const current = await host.readBrightness({ target: args.target, display_id: args.display_id })
    if (!current.ok) return hostFailure('brightness', current, ctx.dryRun)
    if (!mutates) return unchanged(ctx.dryRun, current.state, READ_REASON)
    const next = clampPercent(args.percent !== undefined ? args.percent : current.state.percent + (args.delta ?? 0))
    if (next === current.state.percent) return unchanged(ctx.dryRun, current.state, BRIGHTNESS_SAME)
    const after = { target: args.target, percent: next }
    if (ctx.dryRun) return preview(current.state, after)
    const written = await host.setBrightness({ target: args.target, display_id: args.display_id, percent: next })
    if (!written.ok) return hostFailure('brightness', written, false, current.state)
    if (written.state.percent !== next || written.state.target !== args.target) {
      return failed(false, 'E_UNSUPPORTED', CONTRACT, current.state)
    }
    const handle = remember({
      kind: 'brightness',
      target: args.target,
      display_id: args.display_id,
      percent: current.state.percent,
    })
    return applied(current.state, { target: args.target, percent: written.state.percent }, handle)
  })
}

function nightNext(current: NightShiftState, args: NightArgs): NightShiftState {
  const schedule = args.schedule ?? current.schedule
  let scheduleStart = current.schedule_start
  let scheduleEnd = current.schedule_end
  if (args.schedule === 'custom') {
    scheduleStart = args.schedule_start ?? null
    scheduleEnd = args.schedule_end ?? null
  } else if (args.schedule) {
    scheduleStart = null
    scheduleEnd = null
  }
  return {
    enabled: args.enabled ?? current.enabled,
    kelvin: args.kelvin !== undefined ? args.kelvin : current.kelvin,
    schedule,
    schedule_start: scheduleStart,
    schedule_end: scheduleEnd,
  }
}

async function runNight(host: DisplayHost, input: unknown, ctx: ToolCtx): Promise<NativeOsToolResult> {
  let args: NightArgs
  try {
    args = parseNightArgs(input)
  } catch (error) {
    if (error instanceof SchemaError) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
    throw error
  }
  const mutates = args.enabled !== undefined || args.kelvin !== undefined || args.schedule !== undefined || args.undo_handle !== undefined
  return withIdempotency('native.display.night_shift', args, ctx, mutates, async () => {
    const stopped = aborted(ctx)
    if (stopped) return stopped
    if (args.undo_handle) {
      const record = undoRecords.get(args.undo_handle)
      if (!record || record.kind !== 'night_shift' || !record.night) return failed(ctx.dryRun, 'E_UNSUPPORTED', UNKNOWN_UNDO)
      const current = await host.readNightShift()
      if (!current.ok) return hostFailure('night', current, ctx.dryRun)
      if (ctx.dryRun) return preview(current.state, record.night)
      const written = await host.setNightShift(record.night)
      if (!written.ok) return hostFailure('night', written, false, current.state)
      if (!sameNight(written.state, record.night)) return failed(false, 'E_UNSUPPORTED', CONTRACT, current.state)
      const handle = remember({ kind: 'night_shift', night: cloneNight(current.state) })
      return applied(current.state, written.state, handle)
    }
    const current = await host.readNightShift()
    if (!current.ok) return hostFailure('night', current, ctx.dryRun)
    if (!mutates) return unchanged(ctx.dryRun, current.state, READ_REASON)
    if (args.kelvin !== undefined && current.state.kelvin === null) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', KELVIN, current.state)
    }
    const next = nightNext(current.state, args)
    if (sameNight(current.state, next)) return unchanged(ctx.dryRun, current.state, NIGHT_SAME)
    if (ctx.dryRun) return preview(current.state, next)
    const written = await host.setNightShift(next)
    if (!written.ok) return hostFailure('night', written, false, current.state)
    if (!sameNight(written.state, next)) return failed(false, 'E_UNSUPPORTED', CONTRACT, current.state)
    const handle = remember({ kind: 'night_shift', night: cloneNight(current.state) })
    return applied(current.state, written.state, handle)
  })
}

function proposedMode(current: ModeState, args: ModeArgs): ModeGeometry {
  return {
    width: args.width ?? current.width,
    height: args.height ?? current.height,
    refresh_hz: args.refresh_hz ?? current.refresh_hz,
    rotation: args.rotation ?? current.rotation,
    arrangement: args.arrangement ?? current.arrangement,
  }
}

function armRevert(
  host: DisplayHost,
  clock: DisplayClock,
  key: string,
  handle: string,
  target: DisplayTarget,
  displayId: string | undefined,
  before: ModeGeometry,
): void {
  const existing = pendingModes.get(key)
  if (existing) existing.cancel()
  const timer = clock.schedule(MODE_REVERT_MS, async () => {
    const pending = pendingModes.get(key)
    if (!pending || pending.handle !== handle) return
    pendingModes.delete(key)
    await host.revertMode({ target, display_id: displayId, mode: pending.before })
  })
  pendingModes.set(key, { handle, before, cancel: () => timer.cancel() })
}

async function runMode(host: DisplayHost, clock: DisplayClock, input: unknown, ctx: ToolCtx): Promise<NativeOsToolResult> {
  let args: ModeArgs
  try {
    args = parseModeArgs(input)
  } catch (error) {
    if (error instanceof SchemaError) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
    throw error
  }
  const changing = args.width !== undefined || args.rotation !== undefined || args.arrangement !== undefined
  const mutates = changing || args.undo_handle !== undefined || args.spaces === true || args.confirmed !== undefined
  return withIdempotency('native.display.set_mode', args, ctx, mutates, async () => {
    if (args.spaces === true) return failed(ctx.dryRun, 'E_UNSUPPORTED', SPACES)
    const stopped = aborted(ctx)
    if (stopped) return stopped
    if (args.undo_handle && args.confirmed === true) {
      const pending = [...pendingModes.entries()].find(([, entry]) => entry.handle === args.undo_handle)
      if (!pending) return failed(ctx.dryRun, 'E_UNSUPPORTED', NOT_WAITING)
      const record = undoRecords.get(args.undo_handle)
      if (!record || record.kind !== 'mode' || !record.mode || !record.target) {
        return failed(ctx.dryRun, 'E_UNSUPPORTED', UNKNOWN_UNDO)
      }
      const current = await host.readMode({ target: record.target, display_id: record.display_id })
      if (!current.ok) return hostFailure('mode', current, ctx.dryRun)
      if (ctx.dryRun) return preview(record.mode, geometryOf(current.state))
      pending[1].cancel()
      pendingModes.delete(pending[0])
      return applied(publicMode(current.state), publicMode(current.state), args.undo_handle)
    }
    if (args.undo_handle) {
      const record = undoRecords.get(args.undo_handle)
      if (!record || record.kind !== 'mode' || !record.mode || !record.target) {
        return failed(ctx.dryRun, 'E_UNSUPPORTED', UNKNOWN_UNDO)
      }
      const current = await host.readMode({ target: record.target, display_id: record.display_id })
      if (!current.ok) return hostFailure('mode', current, ctx.dryRun)
      if (ctx.dryRun) return preview(geometryOf(current.state), record.mode)
      const written = await host.revertMode({
        target: record.target,
        display_id: record.display_id,
        mode: record.mode,
      })
      if (!written.ok) return hostFailure('mode', written, false, geometryOf(current.state))
      if (!sameGeometry(geometryOf(written.state), record.mode)) {
        return failed(false, 'E_UNSUPPORTED', CONTRACT, geometryOf(current.state))
      }
      const key = targetKey(record.target, record.display_id)
      const pending = pendingModes.get(key)
      if (pending && pending.handle === args.undo_handle) {
        pending.cancel()
        pendingModes.delete(key)
      }
      const handle = remember({
        kind: 'mode',
        target: record.target,
        display_id: record.display_id,
        mode: geometryOf(current.state),
      })
      return applied(geometryOf(current.state), geometryOf(written.state), handle)
    }
    const current = await host.readMode({ target: args.target, display_id: args.display_id })
    if (!current.ok) return hostFailure('mode', current, ctx.dryRun)
    if (!changing) return unchanged(ctx.dryRun, publicMode(current.state), READ_REASON)
    const key = targetKey(args.target, args.display_id)
    const existing = pendingModes.get(key)
    const baseline = existing ? existing.before : geometryOf(current.state)
    const next = proposedMode(current.state, args)
    const geometryChanged =
      next.width !== current.state.width ||
      next.height !== current.state.height ||
      next.refresh_hz !== current.state.refresh_hz ||
      next.rotation !== current.state.rotation
    if (geometryChanged && !modeListed(current.state.available, next)) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', MODE_MISSING, publicMode(current.state))
    }
    if (sameGeometry(next, geometryOf(current.state)) && !existing) {
      return unchanged(ctx.dryRun, publicMode(current.state), MODE_SAME)
    }
    const afterState = { ...publicMode(current.state), ...next }
    if (ctx.dryRun) return preview(publicMode(current.state), afterState)
    const written = await host.setMode({ target: args.target, display_id: args.display_id, mode: next })
    if (!written.ok) return hostFailure('mode', written, false, publicMode(current.state))
    if (!sameGeometry(geometryOf(written.state), next) || written.state.target !== args.target) {
      return failed(false, 'E_UNSUPPORTED', CONTRACT, publicMode(current.state))
    }
    if (existing) existing.cancel()
    const handle = remember({
      kind: 'mode',
      target: args.target,
      display_id: args.display_id,
      mode: baseline,
    })
    if (args.confirmed !== true) {
      armRevert(host, clock, key, handle, args.target, args.display_id, baseline)
    } else {
      pendingModes.delete(key)
    }
    return applied(publicMode(current.state), { ...publicMode(written.state), ...next }, handle)
  })
}

function publicMode(state: ModeState): ModeState {
  return {
    target: state.target,
    width: state.width,
    height: state.height,
    refresh_hz: state.refresh_hz,
    rotation: state.rotation,
    arrangement: state.arrangement,
    available: state.available.map((item) => ({ ...item })),
  }
}

function tool(
  id: string,
  description: string,
  rungs: readonly string[],
  parse: (input: unknown) => unknown,
  schema: () => Record<string, unknown>,
  run: (input: unknown, ctx: ToolCtx) => Promise<NativeOsToolResult>,
): NativeOsTool {
  return {
    id,
    description,
    tier: 1,
    rungs,
    dry_run: true,
    idempotency_key: `${id}:declared`,
    tier_escalation: [],
    args: {
      parse,
      toJSONSchema: schema,
    },
    run,
  }
}

export function createDisplayTools(host: DisplayHost, clock: DisplayClock = systemDisplayClock()): NativeOsTool[] {
  return [
    tool(
      'native.display.set_brightness',
      'Read and set built-in or external brightness. The current percent is read before any write. External monitors that do not answer DDC/CI fail with that limitation.',
      ['T0', 'T4'],
      parseBrightnessArgs,
      brightnessSchema,
      (input, ctx) => runBrightness(host, input, ctx),
    ),
    tool(
      'native.display.night_shift',
      'Read and set Night Shift. Kelvin is sent only when CoreBrightness already exposes a Kelvin value. Schedules are off, sunset, or a custom start and end.',
      ['T0', 'T4'],
      parseNightArgs,
      nightSchema,
      (input, ctx) => runNight(host, input, ctx),
    ),
    tool(
      'native.display.set_mode',
      'Read and set resolution, refresh rate, rotation, and arrangement. An unconfirmed change reverts after 15 seconds. Virtual desktops are unsupported.',
      ['T0'],
      parseModeArgs,
      modeSchema,
      (input, ctx) => runMode(host, clock, input, ctx),
    ),
  ]
}

export function addDisplayCapabilities(
  server: NativeOsServer,
  host: DisplayHost = defaultDisplayHost(),
  clock?: DisplayClock,
): void {
  for (const item of createDisplayTools(host, clock)) server.add(item)
}

export function register(server: NativeOsServer, host?: DisplayHost, clock?: DisplayClock): void {
  addDisplayCapabilities(server, host, clock)
}

function unconfigured(limitation: DisplayLimitation = 'unconfigured'): DisplayValue<never> {
  return { ok: false, code: codeFor(limitation), limitation }
}

/**
 * The default host follows `OMNIS_NATIVE_HELPER` on every call: set binds to the live helper
 * session, unset keeps the unconfigured E_UNSUPPORTED host.
 */
export function defaultDisplayHost(): DisplayHost {
  const unbound = unconfiguredDisplayHost()
  let bound: { session: HelperSession; host: DisplayHost } | undefined
  function current(): DisplayHost {
    const session = liveHelperSession()
    if (!session) return unbound
    if (bound?.session !== session) bound = { session, host: createHelperDisplayHost(session) }
    return bound.host
  }
  return {
    readBrightness: (input) => current().readBrightness(input),
    setBrightness: (input) => current().setBrightness(input),
    readNightShift: () => current().readNightShift(),
    setNightShift: (input) => current().setNightShift(input),
    readMode: (input) => current().readMode(input),
    setMode: (input) => current().setMode(input),
    revertMode: (input) => current().revertMode(input),
  }
}

export function unconfiguredDisplayHost(): DisplayHost {
  return {
    readBrightness: async () => unconfigured(),
    setBrightness: async () => unconfigured(),
    readNightShift: async () => unconfigured(),
    setNightShift: async () => unconfigured(),
    readMode: async () => unconfigured(),
    setMode: async () => unconfigured(),
    revertMode: async () => unconfigured(),
  }
}

function limitationFrom(error: { code: string; explanation: string } | undefined): DisplayLimitation {
  const explanation = error?.explanation
  if (explanation === DDC) return 'ddc'
  if (explanation === KELVIN) return 'kelvin'
  if (explanation === MODE_MISSING) return 'mode'
  if (explanation === SPACES) return 'spaces'
  if (explanation === UNCONFIGURED) return 'unconfigured'
  if (explanation === CONTRACT) return 'contract'
  if (isGateReason(explanation)) return 'unavailable'
  if (error?.code === 'E_DENIED') return 'denied'
  if (error?.code === 'E_TIMEOUT') return 'timeout'
  return 'rejected'
}

function parseBrightnessState(value: unknown): BrightnessState | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['target', 'percent'])) return undefined
  if (!isTarget(value.target) || !isPercent(value.percent)) return undefined
  return { target: value.target, percent: value.percent }
}

function parseNightState(value: unknown): NightShiftState | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['enabled', 'kelvin', 'schedule', 'schedule_start', 'schedule_end'])) {
    return undefined
  }
  if (typeof value.enabled !== 'boolean' || !isSchedule(value.schedule)) return undefined
  if (value.kelvin !== null && !isKelvin(value.kelvin)) return undefined
  if (value.schedule_start !== null && !isClock(value.schedule_start)) return undefined
  if (value.schedule_end !== null && !isClock(value.schedule_end)) return undefined
  if (value.schedule === 'custom') {
    if (typeof value.schedule_start !== 'string' || typeof value.schedule_end !== 'string') return undefined
  } else if (value.schedule_start !== null || value.schedule_end !== null) {
    return undefined
  }
  return {
    enabled: value.enabled,
    kelvin: value.kelvin,
    schedule: value.schedule,
    schedule_start: value.schedule_start,
    schedule_end: value.schedule_end,
  }
}

function parseOption(value: unknown): ModeOption | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['width', 'height', 'refresh_hz', 'rotation'])) return undefined
  if (!isDimension(value.width) || !isDimension(value.height) || !isRefresh(value.refresh_hz) || !isRotation(value.rotation)) {
    return undefined
  }
  return { width: value.width, height: value.height, refresh_hz: value.refresh_hz, rotation: value.rotation }
}

function parseModeState(value: unknown): ModeState | undefined {
  if (
    !isRecord(value) ||
    !onlyKeys(value, ['target', 'width', 'height', 'refresh_hz', 'rotation', 'arrangement', 'available'])
  ) {
    return undefined
  }
  if (!isTarget(value.target) || !isDimension(value.width) || !isDimension(value.height)) return undefined
  if (!isRefresh(value.refresh_hz) || !isRotation(value.rotation) || !isArrangement(value.arrangement)) return undefined
  if (!Array.isArray(value.available) || value.available.length > 32) return undefined
  const available: ModeOption[] = []
  for (const item of value.available) {
    const option = parseOption(item)
    if (!option) return undefined
    available.push(option)
  }
  return {
    target: value.target,
    width: value.width,
    height: value.height,
    refresh_hz: value.refresh_hz,
    rotation: value.rotation,
    arrangement: value.arrangement,
    available,
  }
}

function taken<T>(result: HelperToolResult, parse: (value: unknown) => T | undefined): T | undefined {
  return parse(result.after) ?? parse(result.before)
}

async function helperValue<T>(
  session: HelperSession,
  method: string,
  params: Record<string, string>,
  dryRun: boolean,
  parse: (value: unknown) => T | undefined,
): Promise<DisplayValue<T>> {
  let result: HelperToolResult
  try {
    result = await session.call({ id: nextId('req'), method, params, dry_run: dryRun })
  } catch {
    return unconfigured('rejected')
  }
  if (!result.ok) {
    const limitation = limitationFrom(result.error)
    return { ok: false, code: codeFor(limitation), limitation }
  }
  const state = taken(result, parse)
  if (!state) return unconfigured('contract')
  return { ok: true, state }
}

function withId(params: Record<string, string>, displayId: string | undefined): Record<string, string> {
  if (!displayId) return params
  return { ...params, display_id: displayId }
}

/**
 * Reads pass dry_run so the helper cannot treat them as writes. The helper
 * must still return the current state. The tool server never copies the
 * helper's explanation unless it is one of the fixed phrases above.
 */
export function createHelperDisplayHost(session: HelperSession): DisplayHost {
  return {
    readBrightness: (input) =>
      helperValue(
        session,
        'display.brightness.read',
        withId({ target: input.target }, input.display_id),
        true,
        parseBrightnessState,
      ),
    setBrightness: (input) =>
      helperValue(
        session,
        'display.brightness.set',
        withId({ target: input.target, percent: String(input.percent) }, input.display_id),
        false,
        parseBrightnessState,
      ),
    readNightShift: () => helperValue(session, 'display.night_shift.read', {}, true, parseNightState),
    setNightShift: (input) => {
      const params: Record<string, string> = {
        enabled: input.enabled ? 'true' : 'false',
        schedule: input.schedule,
      }
      if (input.kelvin !== null) params.kelvin = String(input.kelvin)
      if (input.schedule_start) params.schedule_start = input.schedule_start
      if (input.schedule_end) params.schedule_end = input.schedule_end
      return helperValue(session, 'display.night_shift.set', params, false, parseNightState)
    },
    readMode: (input) =>
      helperValue(session, 'display.mode.read', withId({ target: input.target }, input.display_id), true, parseModeState),
    setMode: (input) => helperValue(session, 'display.mode.set', modeParams(input.target, input.display_id, input.mode), false, parseModeState),
    revertMode: (input) =>
      helperValue(session, 'display.mode.revert', modeParams(input.target, input.display_id, input.mode), false, parseModeState),
  }
}

function modeParams(target: DisplayTarget, displayId: string | undefined, mode: ModeGeometry): Record<string, string> {
  return withId(
    {
      target,
      width: String(mode.width),
      height: String(mode.height),
      refresh_hz: String(mode.refresh_hz),
      rotation: String(mode.rotation),
      arrangement: mode.arrangement,
    },
    displayId,
  )
}
