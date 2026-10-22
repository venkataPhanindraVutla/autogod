/**
 * T-101 audio. The helper is the only OS boundary. Tests pass a fake port.
 * An unset OMNIS_NATIVE_HELPER never opens a device.
 * Per-app volume does not call the helper on macOS: ADR-0001 says macOS has no public
 * API, and this task does not invent a scripting path around that. Elsewhere it uses the
 * helper's `audio.apps.list` and `audio.apps.set_volume`, which a helper that lacks them
 * answers E_UNSUPPORTED (the capability gate).
 */
import { currentPlatform, type PlatformOs } from '@omnis/shared/platform'
import type { HelperCall, HelperErrorCode, HelperToolResult } from '../bridge.js'
import { liveHelperSession } from '../helper-session.js'
import type { NativeOsServer, NativeOsTool, NativeOsToolResult } from '../registry.js'

export const PER_APP_AUDIO_EXPLANATION =
  'Per-app audio on macOS (UC-SYS-005): E_UNSUPPORTED, except browser media and scriptable apps.'

const NOISE_EXPLANATION =
  'Voice Isolation and noise suppression are not scriptable on macOS. The gain was not changed.'

const DEVICE_ID = /^[A-Za-z0-9._-]{1,128}$/
const OUTPUT_HANDLE = /^out:(100|[1-9]?[0-9]):([01])$/
const GAIN_HANDLE = /^gain:(100|[1-9]?[0-9]):([A-Za-z0-9._-]{1,128})$/
const ROUTE_HANDLE = /^route:(input|output):([A-Za-z0-9._-]{1,128})$/

const SECRET_PATTERNS: readonly { source: string; flags: string }[] = [
  { source: '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z ]*PRIVATE KEY-----', flags: 'g' },
  { source: '\\bsk-[A-Za-z0-9_-]{8,}\\b', flags: 'g' },
  { source: '\\bAKIA[0-9A-Z]{16}\\b', flags: 'g' },
  { source: '\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}', flags: 'gi' },
  { source: '\\bgh[pousr]_[A-Za-z0-9_]{10,}\\b', flags: 'g' },
  { source: '\\bxox[baprs]-[A-Za-z0-9-]{10,}\\b', flags: 'g' },
]

export interface AudioPort {
  call(request: HelperCall): Promise<HelperToolResult>
}

interface AudioContext {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

interface OutputState {
  volume: number
  muted: boolean
}

interface Device {
  id: string
  name: string
}

interface RouteState {
  inputs: Device[]
  outputs: Device[]
  input_id: string | null
  output_id: string | null
}

interface GainState {
  gain: number
  device_id: string
}

type VolumeArgs =
  | { action: 'set'; level: number }
  | { action: 'step'; step: number }
  | { action: 'mute' }
  | { action: 'unmute' }
  | { action: 'toggle' }
  | { action: 'undo'; undo_handle: string }

type RouteArgs =
  | { action: 'list' }
  | { action: 'set'; role: 'input' | 'output'; device_id: string }
  | { action: 'undo'; undo_handle: string }

type GainArgs =
  | { action: 'set'; gain: number; device_id?: string; noise_suppression?: boolean }
  | { action: 'undo'; undo_handle: string; noise_suppression?: boolean }

type AppArgs = { app: string; action: 'list' | 'set' | 'mute'; level?: number }

interface Cached {
  argsJson: string
  result: NativeOsToolResult
}

type Read<T> = { ok: true; state: T } | { ok: false; failure: NativeOsToolResult }
type Plan<T> = { ok: true; next: T } | { ok: false; failure: NativeOsToolResult }

const VOLUME_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['set', 'step', 'mute', 'unmute', 'toggle', 'undo'] },
    level: { type: 'integer', minimum: 0, maximum: 100 },
    step: { type: 'integer', minimum: -100, maximum: 100 },
    undo_handle: { type: 'string' },
  },
}

const ROUTE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['list', 'set', 'undo'] },
    role: { type: 'string', enum: ['input', 'output'] },
    device_id: { type: 'string' },
    undo_handle: { type: 'string' },
  },
}

const GAIN_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: { type: 'string', enum: ['set', 'undo'] },
    gain: { type: 'integer', minimum: 0, maximum: 100 },
    device_id: { type: 'string' },
    noise_suppression: { type: 'boolean' },
    undo_handle: { type: 'string' },
  },
}

const APP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['app', 'action'],
  properties: {
    app: { type: 'string' },
    action: { type: 'string', enum: ['list', 'set', 'mute'] },
    level: { type: 'integer', minimum: 0, maximum: 100 },
  },
}

function scrub(text: string): string {
  let next = text
  for (const pattern of SECRET_PATTERNS) {
    next = next.replace(new RegExp(pattern.source, pattern.flags), '[redacted]')
  }
  if (next.length === 0 || next.length > 200) return 'the helper refused the request'
  return next
}

function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => new RegExp(pattern.source, pattern.flags).test(text))
}

function helperFailure(code: HelperErrorCode, explanation: string): HelperToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the request was rejected before it ran',
    error: { code, explanation },
  }
}

function refuse(
  dryRun: boolean,
  code: HelperErrorCode,
  explanation: string,
  options?: { before?: unknown; after?: unknown; undo?: string | null; reason?: string },
): NativeOsToolResult {
  const undo = options?.undo ?? null
  const result: NativeOsToolResult = {
    ok: false,
    dry_run: dryRun,
    before: options?.before ?? null,
    after: options?.after ?? null,
    undo_handle: undo,
    error: { code, explanation },
  }
  if (undo === null) result.undo_unavailable_reason = options?.reason ?? 'the change was not applied'
  return result
}

function succeed(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  undo: string | null,
  reason: string,
): NativeOsToolResult {
  const result: NativeOsToolResult = {
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: undo,
  }
  if (undo === null) result.undo_unavailable_reason = reason
  return result
}

function schemaError(dryRun: boolean): NativeOsToolResult {
  return refuse(dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema', {
    reason: 'the request was rejected before it ran',
  })
}

function aborted(dryRun: boolean): NativeOsToolResult {
  return refuse(dryRun, 'E_TIMEOUT', 'the call was aborted before the helper confirmed the change', {
    reason: 'the request was rejected before it ran',
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictRecord(input: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!isRecord(input)) throw new Error('schema')
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) throw new Error('schema')
  }
  return input
}

function isLevel(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
}

function isDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value) && !looksSecret(value)
}

function isHandle(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && !looksSecret(value)
}

function isPlainName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 256 || looksSecret(value)) return false
  for (const char of value) {
    const code = char.charCodeAt(0)
    if (code < 32 || code === 127) return false
  }
  return true
}

function absent(record: Record<string, unknown>, key: string): boolean {
  return !Object.hasOwn(record, key)
}

function parseVolume(input: unknown): VolumeArgs {
  const record = strictRecord(input, ['action', 'level', 'step', 'undo_handle'])
  const action = record.action
  if (action === 'set') {
    if (!absent(record, 'step') || !absent(record, 'undo_handle') || !isLevel(record.level)) throw new Error('schema')
    return { action, level: record.level }
  }
  if (action === 'step') {
    const step = record.step
    if (!absent(record, 'level') || !absent(record, 'undo_handle')) throw new Error('schema')
    if (typeof step !== 'number' || !Number.isInteger(step) || step === 0 || step < -100 || step > 100) {
      throw new Error('schema')
    }
    return { action, step }
  }
  if (action === 'mute' || action === 'unmute' || action === 'toggle') {
    if (!absent(record, 'level') || !absent(record, 'step') || !absent(record, 'undo_handle')) throw new Error('schema')
    if (action === 'mute') return { action: 'mute' }
    if (action === 'unmute') return { action: 'unmute' }
    return { action: 'toggle' }
  }
  if (action === 'undo') {
    if (!absent(record, 'level') || !absent(record, 'step') || !isHandle(record.undo_handle)) throw new Error('schema')
    return { action, undo_handle: record.undo_handle }
  }
  throw new Error('schema')
}

function parseRoute(input: unknown): RouteArgs {
  const record = strictRecord(input, ['action', 'role', 'device_id', 'undo_handle'])
  const action = record.action
  if (action === 'list') {
    if (!absent(record, 'role') || !absent(record, 'device_id') || !absent(record, 'undo_handle')) throw new Error('schema')
    return { action }
  }
  if (action === 'set') {
    if (!absent(record, 'undo_handle')) throw new Error('schema')
    if (record.role !== 'input' && record.role !== 'output') throw new Error('schema')
    if (!isDeviceId(record.device_id)) throw new Error('schema')
    return { action, role: record.role, device_id: record.device_id }
  }
  if (action === 'undo') {
    if (!absent(record, 'role') || !absent(record, 'device_id') || !isHandle(record.undo_handle)) throw new Error('schema')
    return { action, undo_handle: record.undo_handle }
  }
  throw new Error('schema')
}

function parseGain(input: unknown): GainArgs {
  const record = strictRecord(input, ['action', 'gain', 'device_id', 'noise_suppression', 'undo_handle'])
  const noise = Object.hasOwn(record, 'noise_suppression')
  if (noise && typeof record.noise_suppression !== 'boolean') throw new Error('schema')
  const action = record.action
  if (action === 'set') {
    if (!absent(record, 'undo_handle') || !isLevel(record.gain)) throw new Error('schema')
    if (Object.hasOwn(record, 'device_id') && !isDeviceId(record.device_id)) throw new Error('schema')
    const parsed: GainArgs = { action, gain: record.gain }
    if (typeof record.device_id === 'string') parsed.device_id = record.device_id
    if (noise) parsed.noise_suppression = record.noise_suppression as boolean
    return parsed
  }
  if (action === 'undo') {
    if (!absent(record, 'gain') || !absent(record, 'device_id') || !isHandle(record.undo_handle)) throw new Error('schema')
    const parsed: GainArgs = { action, undo_handle: record.undo_handle }
    if (noise) parsed.noise_suppression = record.noise_suppression as boolean
    return parsed
  }
  throw new Error('schema')
}

function parseApp(input: unknown): AppArgs {
  const record = strictRecord(input, ['app', 'action', 'level'])
  if (!isPlainName(record.app) || record.app.length > 200) throw new Error('schema')
  const action = record.action
  if (action !== 'list' && action !== 'set' && action !== 'mute') throw new Error('schema')
  if (action === 'set') {
    if (!isLevel(record.level)) throw new Error('schema')
    return { app: record.app, action, level: record.level }
  }
  if (!absent(record, 'level')) throw new Error('schema')
  return { app: record.app, action }
}

function argsSchema(parse: (input: unknown) => unknown, schema: Record<string, unknown>): NativeOsTool['args'] {
  return {
    parse(input: unknown) {
      return parse(input)
    },
    toJSONSchema() {
      return schema
    },
  }
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function runIdempotent(
  cache: Map<string, Cached>,
  id: string,
  args: unknown,
  ctx: AudioContext,
  execute: () => Promise<NativeOsToolResult>,
): Promise<NativeOsToolResult> {
  if (!ctx.dryRun && !ctx.idempotencyKey) {
    return Promise.resolve(
      refuse(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call', {
        reason: 'the request was rejected before it ran',
      }),
    )
  }
  const argsJson = canonical(args)
  const key = ctx.idempotencyKey
  if (key) {
    const cached = cache.get(`${id}\0${ctx.dryRun ? 'dry' : 'live'}\0${key}`)
    if (cached) {
      if (cached.argsJson !== argsJson) {
        return Promise.resolve(
          refuse(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments', {
            reason: 'the request was rejected before it ran',
          }),
        )
      }
      return Promise.resolve(structuredClone(cached.result))
    }
  }
  return execute().then((result) => {
    if (key) cache.set(`${id}\0${ctx.dryRun ? 'dry' : 'live'}\0${key}`, { argsJson, result: structuredClone(result) })
    return result
  })
}

async function callPort(port: AudioPort, request: HelperCall): Promise<HelperToolResult> {
  try {
    const result = await port.call(request)
    if (typeof result.ok !== 'boolean') return helperFailure('E_UNSUPPORTED', 'helper response does not match the contract')
    return result
  } catch {
    return helperFailure('E_UNSUPPORTED', 'helper process failed')
  }
}

function fromHelper(dryRun: boolean, result: HelperToolResult, before: unknown): NativeOsToolResult {
  const code = result.error?.code
  const explanation = result.error?.explanation
  if (
    code !== 'E_UNSUPPORTED' &&
    code !== 'E_DENIED' &&
    code !== 'E_TIMEOUT' &&
    code !== 'E_PARTIAL'
  ) {
    return refuse(dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract', { before })
  }
  if (typeof explanation !== 'string' || explanation.length === 0) {
    return refuse(dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract', { before })
  }
  return refuse(dryRun, code, scrub(explanation), { before })
}

function isCode(value: string): value is HelperErrorCode {
  return value === 'E_UNSUPPORTED' || value === 'E_DENIED' || value === 'E_TIMEOUT' || value === 'E_PARTIAL'
}

function asApps(value: unknown): { id: string; name: string; volume: number }[] | undefined {
  if (!isRecord(value) || !Array.isArray(value.apps)) return undefined
  const out: { id: string; name: string; volume: number }[] = []
  for (const item of value.apps) {
    if (!isRecord(item) || typeof item.id !== 'string' || typeof item.name !== 'string' || !isLevel(item.volume)) return undefined
    const entry: Record<string, unknown> = { id: item.id, name: scrub(item.name), volume: item.volume }
    if (typeof item.muted === 'boolean') entry.muted = item.muted
    if (typeof item.pid === 'number' && Number.isInteger(item.pid)) entry.pid = item.pid
    out.push(entry as { id: string; name: string; volume: number })
  }
  return out
}

function clamp(level: number): number {
  if (level < 0) return 0
  if (level > 100) return 100
  return level
}

function asOutput(value: unknown): OutputState | undefined {
  if (!isRecord(value) || !isLevel(value.volume) || typeof value.muted !== 'boolean') return undefined
  if (Object.keys(value).some((key) => key !== 'volume' && key !== 'muted')) return undefined
  return { volume: value.volume, muted: value.muted }
}

function asDevices(value: unknown): Device[] | undefined {
  if (!Array.isArray(value)) return undefined
  const devices: Device[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isRecord(item) || !isDeviceId(item.id) || !isPlainName(item.name)) return undefined
    if (Object.keys(item).some((key) => key !== 'id' && key !== 'name')) return undefined
    if (seen.has(item.id)) return undefined
    seen.add(item.id)
    devices.push({ id: item.id, name: item.name })
  }
  return devices
}

function asActive(value: unknown, devices: Device[]): string | null | undefined {
  if (value === null) return null
  if (!isDeviceId(value)) return undefined
  if (!devices.some((device) => device.id === value)) return undefined
  return value
}

function asRoute(value: unknown): RouteState | undefined {
  if (!isRecord(value)) return undefined
  const allowed = ['inputs', 'outputs', 'input_id', 'output_id']
  if (Object.keys(value).some((key) => !allowed.includes(key))) return undefined
  const inputs = asDevices(value.inputs)
  const outputs = asDevices(value.outputs)
  if (!inputs || !outputs) return undefined
  const input_id = asActive(value.input_id, inputs)
  const output_id = asActive(value.output_id, outputs)
  if (input_id === undefined || output_id === undefined) return undefined
  return { inputs, outputs, input_id, output_id }
}

function asGain(value: unknown): GainState | undefined {
  if (!isRecord(value) || !isLevel(value.gain) || !isDeviceId(value.device_id)) return undefined
  if (Object.keys(value).some((key) => key !== 'gain' && key !== 'device_id')) return undefined
  return { gain: value.gain, device_id: value.device_id }
}

function routeView(state: RouteState): RouteState {
  return {
    inputs: state.inputs.map((device) => ({ id: device.id, name: device.name })),
    outputs: state.outputs.map((device) => ({ id: device.id, name: device.name })),
    input_id: state.input_id,
    output_id: state.output_id,
  }
}

function encodeOutput(state: OutputState): string {
  return `out:${state.volume}:${state.muted ? '1' : '0'}`
}

function decodeOutput(handle: string): OutputState | undefined {
  const match = OUTPUT_HANDLE.exec(handle)
  if (!match) return undefined
  return { volume: Number(match[1]), muted: match[2] === '1' }
}

function encodeGain(state: GainState): string {
  return `gain:${state.gain}:${state.device_id}`
}

function decodeGain(handle: string): GainState | undefined {
  const match = GAIN_HANDLE.exec(handle)
  if (!match || !isDeviceId(match[2])) return undefined
  return { gain: Number(match[1]), device_id: match[2] }
}

function encodeRoute(role: 'input' | 'output', deviceId: string): string {
  return `route:${role}:${deviceId}`
}

function decodeRoute(handle: string): { role: 'input' | 'output'; device_id: string } | undefined {
  const match = ROUTE_HANDLE.exec(handle)
  if (!match || (match[1] !== 'input' && match[1] !== 'output') || !isDeviceId(match[2])) return undefined
  return { role: match[1], device_id: match[2] }
}

function sameOutput(left: OutputState, right: OutputState): boolean {
  return left.volume === right.volume && left.muted === right.muted
}

function sameRoute(left: RouteState, right: RouteState): boolean {
  return left.input_id === right.input_id && left.output_id === right.output_id
}

function sameGain(left: GainState, right: GainState): boolean {
  return left.gain === right.gain && left.device_id === right.device_id
}

async function commitChange<T>(
  ctx: AudioContext,
  read: () => Promise<Read<T>>,
  plan: (before: T) => Plan<T>,
  same: (left: T, right: T) => boolean,
  write: (before: T, next: T) => Promise<NativeOsToolResult | undefined>,
  view: (state: T) => unknown,
  encode: (state: T) => string | null,
  sameReason: string,
  mismatch: string,
  unchanged: string,
): Promise<NativeOsToolResult> {
  if (ctx.signal?.aborted) return aborted(ctx.dryRun)
  const current = await read()
  if (!current.ok) return current.failure
  const planned = plan(current.state)
  if (!planned.ok) return planned.failure
  const before = view(current.state)
  if (same(current.state, planned.next)) {
    return succeed(ctx.dryRun, before, view(planned.next), null, sameReason)
  }
  if (ctx.dryRun) return succeed(true, before, view(planned.next), null, 'dry run applies nothing')
  if (ctx.signal?.aborted) return aborted(false)
  const wrote = await write(current.state, planned.next)
  if (wrote) return wrote
  const confirmed = await read()
  if (!confirmed.ok) {
    const code = confirmed.failure.error?.code
    const handle = encode(current.state)
    return refuse(false, code && isCode(code) ? code : 'E_PARTIAL', confirmed.failure.error?.explanation ?? mismatch, {
      before,
      undo: handle,
      reason: handle ? undefined : 'the previous state cannot be restored',
    })
  }
  const after = view(confirmed.state)
  if (!same(confirmed.state, planned.next)) {
    const changed = !same(confirmed.state, current.state)
    const handle = changed ? encode(current.state) : null
    return refuse(false, 'E_PARTIAL', mismatch, {
      before,
      after,
      undo: handle,
      reason: handle ? undefined : changed ? 'the previous state cannot be restored' : unchanged,
    })
  }
  const handle = encode(current.state)
  if (handle === null) return succeed(false, before, after, null, 'the previous state cannot be restored')
  return succeed(false, before, after, handle, '')
}

function ids(): { next(): string } {
  let n = 0
  return {
    next() {
      n += 1
      return `audio-${n}`
    },
  }
}

async function readOutput(port: AudioPort, id: string, dryRun: boolean): Promise<Read<OutputState>> {
  const result = await callPort(port, { id, method: 'audio.read_output', dry_run: true })
  if (!result.ok) return { ok: false, failure: fromHelper(dryRun, result, null) }
  const state = asOutput(result.after)
  if (!state) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract'),
    }
  }
  return { ok: true, state }
}

async function readRoute(port: AudioPort, id: string, dryRun: boolean): Promise<Read<RouteState>> {
  const result = await callPort(port, { id, method: 'audio.list_devices', dry_run: true })
  if (!result.ok) return { ok: false, failure: fromHelper(dryRun, result, null) }
  const state = asRoute(result.after)
  if (!state) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract'),
    }
  }
  return { ok: true, state }
}

async function readGain(port: AudioPort, id: string, dryRun: boolean): Promise<Read<GainState>> {
  const result = await callPort(port, { id, method: 'audio.read_input_gain', dry_run: true })
  if (!result.ok) return { ok: false, failure: fromHelper(dryRun, result, null) }
  const state = asGain(result.after)
  if (!state) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract'),
    }
  }
  return { ok: true, state }
}

function planOutput(before: OutputState, args: VolumeArgs, dryRun: boolean): Plan<OutputState> {
  if (args.action === 'set') return { ok: true, next: { volume: args.level, muted: before.muted } }
  if (args.action === 'step') return { ok: true, next: { volume: clamp(before.volume + args.step), muted: before.muted } }
  if (args.action === 'mute') return { ok: true, next: { volume: before.volume, muted: true } }
  if (args.action === 'unmute') return { ok: true, next: { volume: before.volume, muted: false } }
  if (args.action === 'toggle') return { ok: true, next: { volume: before.volume, muted: !before.muted } }
  const decoded = decodeOutput(args.undo_handle)
  if (!decoded) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'undo handle is not an output snapshot', {
        before: { volume: before.volume, muted: before.muted },
      }),
    }
  }
  return { ok: true, next: decoded }
}

function devicesFor(state: RouteState, role: 'input' | 'output'): Device[] {
  return role === 'input' ? state.inputs : state.outputs
}

function withActive(state: RouteState, role: 'input' | 'output', deviceId: string): RouteState {
  const next = routeView(state)
  if (role === 'input') next.input_id = deviceId
  else next.output_id = deviceId
  return next
}

function planRoute(before: RouteState, args: RouteArgs, dryRun: boolean): Plan<RouteState> {
  if (args.action === 'list') return { ok: true, next: before }
  const target =
    args.action === 'undo' ? decodeRoute(args.undo_handle) : { role: args.role, device_id: args.device_id }
  if (!target) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'undo handle is not a route snapshot', { before: routeView(before) }),
    }
  }
  const devices = devicesFor(before, target.role)
  if (!devices.some((device) => device.id === target.device_id)) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'that audio device is not connected', { before: routeView(before) }),
    }
  }
  return { ok: true, next: withActive(before, target.role, target.device_id) }
}

function planGain(before: GainState, args: GainArgs, dryRun: boolean): Plan<GainState> {
  if (args.action === 'set') {
    return { ok: true, next: { gain: args.gain, device_id: args.device_id ?? before.device_id } }
  }
  const decoded = decodeGain(args.undo_handle)
  if (!decoded) {
    return {
      ok: false,
      failure: refuse(dryRun, 'E_UNSUPPORTED', 'undo handle is not an input gain snapshot', {
        before: { gain: before.gain, device_id: before.device_id },
      }),
    }
  }
  return { ok: true, next: decoded }
}

function defineTool(
  spec: {
    id: string
    description: string
    rungs: readonly string[]
    schema: Record<string, unknown>
    parse: (input: unknown) => unknown
    execute: (args: unknown, ctx: AudioContext) => Promise<NativeOsToolResult>
    /**
     * Per-app audio never applies, so a missing call key must not replace
     * the ADR-0001 explanation. The declared idempotency_key stays on the tool.
     */
    skipCallKey?: boolean
  },
  cache: Map<string, Cached>,
): NativeOsTool {
  return {
    id: spec.id,
    description: spec.description,
    tier: 1,
    rungs: spec.rungs,
    dry_run: true,
    idempotency_key: spec.id,
    tier_escalation: [],
    args: argsSchema(spec.parse, spec.schema),
    run(args, ctx) {
      let parsed: unknown
      try {
        parsed = spec.parse(args)
      } catch {
        return Promise.resolve(schemaError(ctx.dryRun))
      }
      if (spec.skipCallKey) return spec.execute(parsed, ctx)
      return runIdempotent(cache, spec.id, parsed, ctx, () => spec.execute(parsed, ctx))
    },
  }
}

export function createAudioTools(port: AudioPort, os: PlatformOs = currentPlatform().os): readonly NativeOsTool[] {
  const cache = new Map<string, Cached>()
  const sequence = ids()
  const setVolume = defineTool(
    {
      id: 'native.audio.set_volume',
      description:
        'Set, step, mute, unmute, or toggle the system output. dry_run returns the planned level and mute flag and does not change the device.',
      rungs: ['T0'],
      schema: VOLUME_SCHEMA,
      parse: parseVolume,
      async execute(args, ctx) {
        const parsed = args as VolumeArgs
        return commitChange(
          ctx,
          () => readOutput(port, sequence.next(), ctx.dryRun),
          (before) => planOutput(before, parsed, ctx.dryRun),
          sameOutput,
          async (before, next) => {
            const result = await callPort(port, {
              id: sequence.next(),
              method: 'audio.write_output',
              params: { volume: String(next.volume), muted: next.muted ? 'true' : 'false' },
              dry_run: false,
            })
            if (!result.ok) return fromHelper(false, result, { volume: before.volume, muted: before.muted })
            return undefined
          },
          (state) => ({ volume: state.volume, muted: state.muted }),
          encodeOutput,
          'the output state is already the requested state',
          'output read-back does not match the requested state',
          'the output state did not change',
        )
      },
    },
    cache,
  )

  const appVolume = defineTool(
    {
      id: 'native.audio.app_volume',
      description:
        'Per-application volume: list or set the volume of one application\'s audio streams. macOS has no public API for it, so there every call returns E_UNSUPPORTED.',
      rungs: ['T2'],
      schema: APP_SCHEMA,
      parse: parseApp,
      skipCallKey: true,
      async execute(args, ctx) {
        if (os === 'darwin') {
          return refuse(ctx.dryRun, 'E_UNSUPPORTED', PER_APP_AUDIO_EXPLANATION, {
            reason: 'per-app audio has no undo because the OS cannot apply it',
          })
        }
        const parsed = args as AppArgs
        if (ctx.signal?.aborted) return aborted(ctx.dryRun)
        if (parsed.action === 'mute') {
          return refuse(ctx.dryRun, 'E_UNSUPPORTED', 'muting a single application is not available on this system', {
            reason: 'nothing was changed',
          })
        }
        if (parsed.action === 'list') {
          const listed = await callPort(port, { id: sequence.next(), method: 'audio.apps.list', dry_run: false })
          if (!listed.ok) return fromHelper(ctx.dryRun, listed, null)
          const apps = asApps(listed.after)
          if (!apps) return refuse(ctx.dryRun, 'E_UNSUPPORTED', 'helper response does not match the contract')
          const wanted = parsed.app.toLowerCase()
          const view = { apps: apps.filter((entry) => entry.name.toLowerCase() === wanted) }
          return succeed(ctx.dryRun, view, view, null, 'a list changes nothing')
        }
        const wrote = await callPort(port, {
          id: sequence.next(),
          method: 'audio.apps.set_volume',
          params: { app: parsed.app, volume: String(parsed.level) },
          dry_run: ctx.dryRun,
        })
        if (!wrote.ok) return fromHelper(ctx.dryRun, wrote, wrote.before)
        return succeed(ctx.dryRun, wrote.before, wrote.after, null, 'the previous volume is in before')
      },
    },
    cache,
  )

  const setRoute = defineTool(
    {
      id: 'native.audio.set_route',
      description:
        'List audio devices or switch the default input or output. dry_run returns the planned route and does not switch.',
      rungs: ['T0'],
      schema: ROUTE_SCHEMA,
      parse: parseRoute,
      async execute(args, ctx) {
        const parsed = args as RouteArgs
        if (parsed.action === 'list') {
          if (ctx.signal?.aborted) return aborted(ctx.dryRun)
          const current = await readRoute(port, sequence.next(), ctx.dryRun)
          if (!current.ok) return current.failure
          const view = routeView(current.state)
          return succeed(ctx.dryRun, routeView(current.state), view, null, 'a device list changes nothing')
        }
        const role = parsed.action === 'set' ? parsed.role : decodeRoute(parsed.undo_handle)?.role
        return commitChange(
          ctx,
          () => readRoute(port, sequence.next(), ctx.dryRun),
          (before) => planRoute(before, parsed, ctx.dryRun),
          sameRoute,
          async (before, next) => {
            if (!role) return refuse(false, 'E_UNSUPPORTED', 'undo handle is not a route snapshot')
            const deviceId = role === 'input' ? next.input_id : next.output_id
            if (!deviceId) return refuse(false, 'E_UNSUPPORTED', 'that audio device is not connected', { before: routeView(before) })
            const result = await callPort(port, {
              id: sequence.next(),
              method: 'audio.set_route',
              params: { role, device_id: deviceId },
              dry_run: false,
            })
            if (!result.ok) return fromHelper(false, result, routeView(before))
            return undefined
          },
          routeView,
          (state) => {
            if (!role) return null
            const deviceId = role === 'input' ? state.input_id : state.output_id
            return deviceId ? encodeRoute(role, deviceId) : null
          },
          'the route is already the requested device',
          'the active audio device read-back does not match the requested route',
          'the route did not change',
        )
      },
    },
    cache,
  )

  const setInputGain = defineTool(
    {
      id: 'native.audio.set_input_gain',
      description:
        'Set the microphone gain and read it back. Noise suppression is not scriptable and is refused without a write.',
      rungs: ['T0', 'T4'],
      schema: GAIN_SCHEMA,
      parse: parseGain,
      async execute(args, ctx) {
        const parsed = args as GainArgs
        if (parsed.noise_suppression !== undefined) {
          return refuse(ctx.dryRun, 'E_UNSUPPORTED', NOISE_EXPLANATION, {
            reason: 'noise suppression was not applied',
          })
        }
        const requestedDevice = parsed.action === 'set' ? parsed.device_id : undefined
        return commitChange(
          ctx,
          () => readGain(port, sequence.next(), ctx.dryRun),
          (before) => planGain(before, parsed, ctx.dryRun),
          sameGain,
          async (before, next) => {
            const params: Record<string, string> = { gain: String(next.gain) }
            if (requestedDevice) params.device_id = requestedDevice
            if (parsed.action === 'undo') params.device_id = next.device_id
            const result = await callPort(port, {
              id: sequence.next(),
              method: 'audio.write_input_gain',
              params,
              dry_run: false,
            })
            if (!result.ok) return fromHelper(false, result, { gain: before.gain, device_id: before.device_id })
            return undefined
          },
          (state) => ({ gain: state.gain, device_id: state.device_id }),
          encodeGain,
          'the input gain is already the requested level',
          'input gain read-back does not match the requested level',
          'the input gain did not change',
        )
      },
    },
    cache,
  )

  return [setVolume, appVolume, setRoute, setInputGain]
}

function unboundPort(): AudioPort {
  return {
    call(request) {
      const session = liveHelperSession()
      if (!session) {
        return Promise.resolve(helperFailure('E_UNSUPPORTED', 'the native helper binary is not configured'))
      }
      return session.call(request)
    },
  }
}

export function register(server: NativeOsServer, port?: AudioPort): void {
  for (const tool of createAudioTools(port ?? unboundPort())) server.add(tool)
}
