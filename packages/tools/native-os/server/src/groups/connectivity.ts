import { currentPlatform, isAbsolutePath } from '@omnis/shared/platform'
import type { HelperSession, HelperToolResult } from '../bridge.js'
import { isGateReason, liveHelperSession } from '../helper-session.js'
import type { NativeOsServer, NativeOsTool, NativeOsToolResult } from '../registry.js'

/**
 * T-103. OS effects go through the helper session so a test can fake the
 * bridge. The default session does not spawn a process. Wi-Fi passwords are
 * resolved from {{cred:name}} and are not copied into a result, error, or log.
 * Helper explanation text is replaced because it can echo that password.
 */

export const HOTSPOT_EXPLANATION =
  'Hotspot setup (UC-SYS-010): System Settings via GUI, grade C.'

export const PAIRING_EXPLANATION = 'first-time pairing of an unknown device needs the T4 rung'

export const BACKLIGHT_EXPLANATION =
  'Keyboard backlight has no public API on this system and needs the T4 rung.'

export const CREDENTIAL_EXPLANATION = 'Wi-Fi credentials must be a {{cred:name}} reference'

export const CONNECTIVITY_HELPER_METHODS = {
  wifiStatus: 'net.wifi.status',
  wifiScan: 'net.wifi.scan',
  wifiPower: 'net.wifi.set_power',
  wifiConnect: 'net.wifi.connect',
  wifiDisconnect: 'net.wifi.disconnect',
  btStatus: 'net.bluetooth.status',
  btPower: 'net.bluetooth.set_power',
  btScan: 'net.bluetooth.scan',
  btConnect: 'net.bluetooth.connect',
  btDisconnect: 'net.bluetooth.disconnect',
  btBattery: 'net.bluetooth.battery',
  radiosRead: 'net.radios.read',
  radiosSet: 'net.radios.set',
  inputRead: 'input.read',
  inputWrite: 'input.write',
  volumes: 'storage.volumes',
  blockers: 'storage.blockers',
  eject: 'storage.eject',
  mount: 'storage.mount',
} as const

const WIFI = 'native.net.wifi'
const BLUETOOTH = 'native.net.bluetooth'
const HOTSPOT = 'native.net.hotspot'
const AIRPLANE = 'native.net.airplane'
const INPUT = 'native.input.tune'
const EJECT = 'native.storage.eject'

const DRY_REASON = 'dry run applies nothing'
const READ_REASON = 'a read changes nothing'
const FAILED_REASON = 'the call failed before a reversible change was committed'
const ALREADY_REASON = 'already in the requested state'
const KEY_REASON = 'a mutation requires an idempotency key on the call'
const SCHEMA_REASON = 'arguments do not match the schema'
const CONTRACT_REASON = 'helper response does not match the contract'
const HANDLE_RE = /^undo_[1-9][0-9]{0,8}$/
const CRED_RE = /^\{\{cred:([A-Za-z][A-Za-z0-9_-]{0,127})\}\}$/
const SECRET_TEXT = /sk-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|Bearer\s+\S+/i
const SENSITIVE_KEY =
  /^(password|passwd|secret|token|api_key|apikey|authorization|psk|passkey|credential|credentials|file_body|filebody|screenshot)$/i

type ErrorCode = NonNullable<NativeOsToolResult['error']>['code']
type Power = 'on' | 'off'

interface Ctx {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

export interface CredentialResolver {
  resolve(reference: string, signal: AbortSignal | undefined): Promise<string>
}

export interface ConnectivityLog {
  info(event: string, fields: { ok: true }): void
  error(event: string, fields: { ok: false; code: ErrorCode }): void
}

export interface ConnectivityDeps {
  session?: HelperSession
  broker?: CredentialResolver
  log?: ConnectivityLog
}

interface WifiStatus {
  power: Power
  ssid: string | null
  ip: string | null
  gateway: string | null
  subnet: string | null
}

interface Network {
  ssid: string
  rssi: number
  security: 'open' | 'wep' | 'wpa' | 'wpa2' | 'wpa3' | 'unknown'
}

interface Device {
  name: string
  address: string
  paired: boolean
  connected: boolean
  battery_percent: number | null
}

interface Radio {
  wifi: Power
  bluetooth: Power
}

interface InputSnapshot {
  keyboard_backlight: number | null
  backlight_supported: boolean
  scroll: 'natural' | 'standard'
  pointer_acceleration: number
  tracking_speed: number
  double_click_threshold_ms: number
}

interface InputPatch {
  scroll?: 'natural' | 'standard'
  pointer_acceleration?: number
  tracking_speed?: number
  double_click_threshold_ms?: number
  keyboard_backlight?: number
}

interface Blocker {
  pid: number
  name: string
}

type UndoEntry =
  | { capability: typeof WIFI; kind: 'power'; enabled: boolean }
  | { capability: typeof WIFI; kind: 'disconnect' }
  | { capability: typeof BLUETOOTH; kind: 'power'; enabled: boolean }
  | { capability: typeof BLUETOOTH; kind: 'connection'; address: string; connected: boolean }
  | { capability: typeof AIRPLANE; kind: 'leave' | 'reenter'; prior: Radio }
  | { capability: typeof INPUT; kind: 'input'; params: Record<string, string> }
  | { capability: typeof EJECT; kind: 'mount'; label: string }

interface Journal {
  airplane: { active: boolean; prior: Radio | null }
  next(): string
  put(handle: string, entry: UndoEntry): void
  peek(handle: string): UndoEntry | undefined
  take(handle: string): void
}

interface Env {
  session: HelperSession
  broker: CredentialResolver
  log: ConnectivityLog
  journal: Journal
  seq: { n: number }
}

type Step<T> = { ok: true; value: T } | { ok: false; code: ErrorCode; explanation: string }

class ArgsError extends Error {
  constructor() {
    super(SCHEMA_REASON)
    this.name = 'ArgsError'
  }
}

const HELPER_EXPLANATION: Record<ErrorCode, string> = {
  E_DENIED: 'permission was refused',
  E_TIMEOUT: 'the helper did not respond before the deadline',
  E_PARTIAL: 'the helper applied only part of the change',
  E_UNSUPPORTED: 'the helper cannot perform that operation',
}

const unconfigured: HelperSession = {
  async call(): Promise<HelperToolResult> {
    return {
      ok: false,
      dry_run: false,
      before: null,
      after: null,
      undo_handle: null,
      undo_unavailable_reason: 'the helper is not configured',
      error: { code: 'E_UNSUPPORTED', explanation: 'the native helper is not configured' },
    }
  },
  close() {},
}

/** T-106. Shared live session when `OMNIS_NATIVE_HELPER` is set (read per call); otherwise `unconfigured`. */
const sharedSession: HelperSession = {
  call(request) {
    const session = liveHelperSession()
    return session ? session.call(request) : unconfigured.call(request)
  },
  close() {},
}

const unconfiguredBroker: CredentialResolver = {
  resolve() {
    return Promise.reject(new Error('broker'))
  },
}

const silentLog: ConnectivityLog = {
  info() {},
  error() {},
}

function finish(env: Env, id: string, result: NativeOsToolResult): NativeOsToolResult {
  if (result.ok) env.log.info(id, { ok: true })
  else env.log.error(id, { ok: false, code: result.error?.code ?? 'E_UNSUPPORTED' })
  return result
}

function success(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  handle: string | null,
  reason: string,
): NativeOsToolResult {
  if (handle === null) {
    return {
      ok: true,
      dry_run: dryRun,
      before,
      after,
      undo_handle: null,
      undo_unavailable_reason: reason,
    }
  }
  return { ok: true, dry_run: dryRun, before, after, undo_handle: handle }
}

function failure(dryRun: boolean, code: ErrorCode, explanation: string, before: unknown = null): NativeOsToolResult {
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: FAILED_REASON,
    error: { code, explanation },
  }
}

function deniedKey(ctx: Ctx): NativeOsToolResult | undefined {
  if (ctx.dryRun) return undefined
  if (typeof ctx.idempotencyKey === 'string' && ctx.idempotencyKey.length > 0) return undefined
  return failure(false, 'E_UNSUPPORTED', KEY_REASON)
}

function isCode(value: string): value is ErrorCode {
  return value === 'E_UNSUPPORTED' || value === 'E_DENIED' || value === 'E_TIMEOUT' || value === 'E_PARTIAL'
}

function record(input: unknown): Record<string, unknown> | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const proto = Object.getPrototypeOf(input) as unknown
  if (proto !== Object.prototype && proto !== null) return undefined
  return input as Record<string, unknown>
}

function allowedKeys(input: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(input).every((key) => allowed.includes(key))
}

function parsePower(value: unknown): Power | undefined {
  if (value === 'on' || value === 'off') return value
  return undefined
}

function parseSsid(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 1 || value.length > 32) return undefined
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return undefined
  }
  return value
}

function parseVolume(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  let label = value
  if (label.startsWith('/Volumes/')) label = label.slice('/Volumes/'.length)
  if (label.length < 1 || label.length > 64) return undefined
  if (label.includes('/') || label.includes('\\') || label.includes('..')) return undefined
  if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(label)) return undefined
  if (label.endsWith(' ') || label.endsWith('.')) return undefined
  return label
}

function parseMac(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(value)) return undefined
  return value.toLowerCase()
}

function parseDeviceName(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/.test(value)) return undefined
  if (SECRET_TEXT.test(value)) return undefined
  return value
}

function parseUnit(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 3) return undefined
  const scaled = Math.round(value * 100)
  if (Math.abs(value * 100 - scaled) > 1e-6) return undefined
  return scaled / 100
}

function parseMs(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 2000) return undefined
  return value
}

function parseBacklight(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 100) return undefined
  return value
}

function parseIp(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (!/^((25[0-5]|2[0-4]\d|[01]?\d?\d)\.){3}(25[0-5]|2[0-4]\d|[01]?\d?\d)$/.test(value)) return null
  return value
}

function safeProcessName(value: unknown): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9 ._-]{1,64}$/.test(value)) return 'unknown'
  if (SECRET_TEXT.test(value)) return 'unknown'
  return value
}

function credentialName(value: string): string | undefined {
  return CRED_RE.exec(value)?.[1]
}

function strip(value: unknown, secret?: string): unknown {
  if (typeof value === 'string') {
    if (secret && secret.length > 0 && value.includes(secret)) return undefined
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value
  if (Array.isArray(value)) return value.map((item) => strip(item, secret))
  if (typeof value !== 'object' || value === null) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) continue
    if (secret && key.includes(secret)) continue
    const next = strip(inner, secret)
    if (next !== undefined) out[key] = next
  }
  return out
}

function createJournal(): Journal {
  let n = 0
  const entries = new Map<string, UndoEntry>()
  const order: string[] = []
  return {
    airplane: { active: false, prior: null },
    next() {
      n += 1
      return `undo_${n}`
    },
    put(handle, entry) {
      entries.set(handle, entry)
      order.push(handle)
      while (order.length > 64) {
        const old = order.shift()
        if (old) entries.delete(old)
      }
    },
    peek(handle) {
      return entries.get(handle)
    },
    take(handle) {
      entries.delete(handle)
    },
  }
}

async function callHelper<T>(
  env: Env,
  ctx: Ctx,
  method: string,
  params: Record<string, string> | undefined,
  parse: (after: unknown) => T | undefined,
  secret?: string,
): Promise<Step<T>> {
  if (ctx.signal?.aborted) return { ok: false, code: 'E_TIMEOUT', explanation: 'the call was aborted' }
  env.seq.n += 1
  let result: HelperToolResult
  try {
    const request: { id: string; method: string; params?: Record<string, string>; dry_run: boolean } = {
      id: `c${env.seq.n}`,
      method,
      dry_run: ctx.dryRun,
    }
    if (params) request.params = params
    result = await env.session.call(request)
  } catch {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'helper process failed' }
  }
  if (!result.ok) {
    const code = result.error && isCode(result.error.code) ? result.error.code : 'E_UNSUPPORTED'
    // The capability gate's reason names the method and the OS only; every other helper text stays replaced.
    const gate = code === 'E_UNSUPPORTED' && isGateReason(result.error?.explanation)
    return { ok: false, code, explanation: gate ? (result.error?.explanation as string) : HELPER_EXPLANATION[code] }
  }
  const value = parse(strip(result.after, secret))
  if (value === undefined) return { ok: false, code: 'E_UNSUPPORTED', explanation: CONTRACT_REASON }
  return { ok: true, value }
}

function remember(env: Env, entry: UndoEntry): string {
  const handle = env.journal.next()
  env.journal.put(handle, entry)
  return handle
}

function lookup(env: Env, handle: string, capability: UndoEntry['capability']): Step<UndoEntry> {
  if (!HANDLE_RE.test(handle)) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'undo handle is unknown' }
  const entry = env.journal.peek(handle)
  if (!entry) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'undo handle is unknown' }
  if (entry.capability !== capability) {
    return { ok: false, code: 'E_DENIED', explanation: 'undo handle does not belong to this capability' }
  }
  return { ok: true, value: entry }
}

function parseWifiStatus(after: unknown): WifiStatus | undefined {
  const body = record(after)
  if (!body) return undefined
  const power = parsePower(body.power)
  if (!power) return undefined
  return {
    power,
    ssid: parseSsid(body.ssid) ?? null,
    ip: parseIp(body.ip),
    gateway: parseIp(body.gateway),
    subnet: parseIp(body.subnet),
  }
}

function parseNetworks(after: unknown): Network[] | undefined {
  const body = record(after)
  if (!body || !Array.isArray(body.networks)) return undefined
  const networks: Network[] = []
  const security = new Set(['open', 'wep', 'wpa', 'wpa2', 'wpa3', 'unknown'])
  for (const item of body.networks) {
    const row = record(item)
    if (!row) continue
    const ssid = parseSsid(row.ssid)
    if (!ssid || typeof row.rssi !== 'number' || !Number.isInteger(row.rssi) || row.rssi < -120 || row.rssi > 0) continue
    if (typeof row.security !== 'string' || !security.has(row.security)) continue
    networks.push({ ssid, rssi: row.rssi, security: row.security as Network['security'] })
  }
  return networks
}

function parseDevice(value: unknown): Device | undefined {
  const body = record(value)
  if (!body || typeof body.paired !== 'boolean' || typeof body.connected !== 'boolean') return undefined
  const address = parseMac(body.address)
  if (!address) return undefined
  let battery: number | null = null
  if (body.battery_percent !== null && body.battery_percent !== undefined) {
    if (typeof body.battery_percent !== 'number' || !Number.isInteger(body.battery_percent)) return undefined
    if (body.battery_percent < 0 || body.battery_percent > 100) return undefined
    battery = body.battery_percent
  }
  const name = parseDeviceName(body.name) ?? 'unknown'
  return { name, address, paired: body.paired, connected: body.connected, battery_percent: battery }
}

function parseDevices(value: unknown): Device[] | undefined {
  if (!Array.isArray(value)) return undefined
  const devices: Device[] = []
  for (const item of value) {
    const device = parseDevice(item)
    if (!device) return undefined
    devices.push(device)
  }
  return devices
}

function parseBtStatus(after: unknown): { power: Power; devices: Device[] } | undefined {
  const body = record(after)
  if (!body) return undefined
  const power = parsePower(body.power)
  const devices = parseDevices(body.devices)
  if (!power || !devices) return undefined
  return { power, devices }
}

function parseRadios(after: unknown): Radio | undefined {
  const body = record(after)
  if (!body) return undefined
  const wifi = parsePower(body.wifi)
  const bluetooth = parsePower(body.bluetooth)
  if (!wifi || !bluetooth) return undefined
  return { wifi, bluetooth }
}

function parseInputSnapshot(after: unknown): InputSnapshot | undefined {
  const body = record(after)
  if (!body || typeof body.backlight_supported !== 'boolean') return undefined
  if (body.scroll !== 'natural' && body.scroll !== 'standard') return undefined
  const pointer = parseUnit(body.pointer_acceleration)
  const tracking = parseUnit(body.tracking_speed)
  const click = parseMs(body.double_click_threshold_ms)
  if (pointer === undefined || tracking === undefined || click === undefined) return undefined
  let backlight: number | null = null
  if (body.backlight_supported) {
    const level = parseBacklight(body.keyboard_backlight)
    if (level === undefined) return undefined
    backlight = level
  } else if (body.keyboard_backlight !== null && body.keyboard_backlight !== undefined) {
    return undefined
  }
  return {
    keyboard_backlight: backlight,
    backlight_supported: body.backlight_supported,
    scroll: body.scroll,
    pointer_acceleration: pointer,
    tracking_speed: tracking,
    double_click_threshold_ms: click,
  }
}

interface VolumeRow {
  label: string
  /** The mount point the helper reported, when it reported one. */
  mount?: string
}

function parseMount(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length < 1 || value.length > 512) return undefined
  for (const char of value) if ((char.codePointAt(0) ?? 0) < 0x20) return undefined
  return isAbsolutePath(value) ? value : undefined
}

function parseLabels(after: unknown): VolumeRow[] | undefined {
  const body = record(after)
  if (!body || !Array.isArray(body.volumes)) return undefined
  const labels: VolumeRow[] = []
  for (const item of body.volumes) {
    const row = record(item)
    if (!row) return undefined
    const label = parseVolume(row.label)
    if (!label) return undefined
    const mount = parseMount(row.mount)
    labels.push(mount ? { label, mount } : { label })
  }
  return labels
}

function parseBlockers(after: unknown): Blocker[] | undefined {
  const body = record(after)
  if (!body || !Array.isArray(body.blockers)) return undefined
  const blockers: Blocker[] = []
  for (const item of body.blockers) {
    const row = record(item)
    if (!row || typeof row.pid !== 'number' || !Number.isInteger(row.pid) || row.pid < 1 || row.pid > 2_147_483_647) {
      return undefined
    }
    blockers.push({ pid: row.pid, name: safeProcessName(row.name) })
  }
  return blockers
}

function readWifi(env: Env, ctx: Ctx, secret?: string): Promise<Step<WifiStatus>> {
  return callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.wifiStatus, undefined, parseWifiStatus, secret)
}

function readBt(env: Env, ctx: Ctx): Promise<Step<{ power: Power; devices: Device[] }>> {
  return callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.btStatus, undefined, parseBtStatus)
}

function findDevice(devices: readonly Device[], selector: { address?: string; name?: string }): Device | 'ambiguous' | undefined {
  if (selector.address) return devices.find((device) => device.address === selector.address)
  const matches = devices.filter((device) => device.name === selector.name)
  if (matches.length > 1) return 'ambiguous'
  return matches[0]
}

function scrubWifi(status: WifiStatus, secret: string, ssid: string): WifiStatus {
  const clean = (value: string | null): string | null => (value !== null && value.includes(secret) ? null : value)
  const keepSsid = status.ssid === ssid && !ssid.includes(secret)
  return {
    power: status.power,
    ssid: keepSsid ? ssid : clean(status.ssid),
    ip: clean(status.ip),
    gateway: clean(status.gateway),
    subnet: clean(status.subnet),
  }
}

type WifiArgs =
  | { action: 'status' | 'scan' | 'disconnect' }
  | { action: 'set_power'; enabled: boolean }
  | { action: 'connect'; ssid: string; credential: string }
  | { action: 'undo'; handle: string }

function parseWifiArgs(input: unknown): WifiArgs {
  const body = record(input)
  if (!body || typeof body.action !== 'string') throw new ArgsError()
  if (body.action === 'status' || body.action === 'scan' || body.action === 'disconnect') {
    if (!allowedKeys(body, ['action'])) throw new ArgsError()
    return { action: body.action }
  }
  if (body.action === 'set_power') {
    if (!allowedKeys(body, ['action', 'enabled']) || typeof body.enabled !== 'boolean') throw new ArgsError()
    return { action: 'set_power', enabled: body.enabled }
  }
  if (body.action === 'connect') {
    if (!allowedKeys(body, ['action', 'ssid', 'credential'])) throw new ArgsError()
    const ssid = parseSsid(body.ssid)
    if (!ssid || typeof body.credential !== 'string' || body.credential.length < 1 || body.credential.length > 160) {
      throw new ArgsError()
    }
    return { action: 'connect', ssid, credential: body.credential }
  }
  if (body.action === 'undo') {
    if (!allowedKeys(body, ['action', 'handle']) || typeof body.handle !== 'string') throw new ArgsError()
    return { action: 'undo', handle: body.handle }
  }
  throw new ArgsError()
}

async function runWifi(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const args = parseWifiArgs(input)
  if (args.action === 'status') {
    const status = await readWifi(env, ctx)
    if (!status.ok) return finish(env, WIFI, failure(ctx.dryRun, status.code, status.explanation))
    return finish(env, WIFI, success(ctx.dryRun, null, status.value, null, READ_REASON))
  }
  if (args.action === 'scan') {
    const status = await readWifi(env, ctx)
    if (!status.ok) return finish(env, WIFI, failure(ctx.dryRun, status.code, status.explanation))
    if (status.value.power !== 'on') return finish(env, WIFI, failure(ctx.dryRun, 'E_DENIED', 'Wi-Fi radio is off', status.value))
    const scan = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.wifiScan, undefined, parseNetworks)
    if (!scan.ok) return finish(env, WIFI, failure(ctx.dryRun, scan.code, scan.explanation, status.value))
    return finish(env, WIFI, success(ctx.dryRun, status.value, { networks: scan.value }, null, READ_REASON))
  }
  if (args.action === 'set_power') return finish(env, WIFI, await setWifiPower(env, ctx, args.enabled))
  if (args.action === 'disconnect') return finish(env, WIFI, await disconnectWifi(env, ctx))
  if (args.action === 'undo') return finish(env, WIFI, await undoWifi(env, ctx, args.handle))
  if (args.action === 'connect') return finish(env, WIFI, await connectWifi(env, ctx, args.ssid, args.credential))
  return finish(env, WIFI, failure(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA_REASON))
}

async function setWifiPower(env: Env, ctx: Ctx, enabled: boolean): Promise<NativeOsToolResult> {
  const status = await readWifi(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  const next: Power = enabled ? 'on' : 'off'
  const after = { ...status.value, power: next }
  if (ctx.dryRun) return success(true, status.value, after, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  if (status.value.power === next) return success(false, status.value, status.value, null, ALREADY_REASON)
  const wrote = await callHelper(
    env,
    ctx,
    CONNECTIVITY_HELPER_METHODS.wifiPower,
    { enabled: enabled ? 'true' : 'false' },
    () => true,
  )
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, status.value)
  const handle = remember(env, { capability: WIFI, kind: 'power', enabled: status.value.power === 'on' })
  return success(false, status.value, after, handle, '')
}

async function disconnectWifi(env: Env, ctx: Ctx): Promise<NativeOsToolResult> {
  const status = await readWifi(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  const after = { ...status.value, ssid: null, ip: null, gateway: null, subnet: null }
  if (!status.value.ssid) return success(ctx.dryRun, status.value, status.value, null, 'already disconnected')
  if (ctx.dryRun) return success(true, status.value, after, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.wifiDisconnect, undefined, () => true)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, status.value)
  return success(
    false,
    status.value,
    after,
    null,
    'rejoining the previous network needs a credential reference, which is not retained',
  )
}

async function connectWifi(env: Env, ctx: Ctx, ssid: string, credential: string): Promise<NativeOsToolResult> {
  const status = await readWifi(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  if (status.value.power !== 'on') return failure(ctx.dryRun, 'E_DENIED', 'Wi-Fi radio is off', status.value)
  const name = credentialName(credential)
  if (!name) return failure(ctx.dryRun, 'E_DENIED', CREDENTIAL_EXPLANATION, status.value)
  if (status.value.ssid === ssid) return success(ctx.dryRun, status.value, status.value, null, 'already connected to that network')
  const preview = { ...status.value, ssid }
  if (ctx.dryRun) return success(true, status.value, preview, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  let secret: string
  try {
    const resolved = await env.broker.resolve(`{{cred:${name}}}`, ctx.signal)
    if (typeof resolved !== 'string' || resolved.length === 0) {
      return failure(false, 'E_DENIED', 'credential broker returned an empty value', status.value)
    }
    secret = resolved
  } catch {
    return failure(false, 'E_DENIED', `missing credential {{cred:${name}}}`, status.value)
  }
  const wrote = await callHelper(
    env,
    ctx,
    CONNECTIVITY_HELPER_METHODS.wifiConnect,
    { ssid, password: secret },
    () => true,
    secret,
  )
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, status.value)
  const reread = await readWifi(env, ctx, secret)
  const after = scrubWifi(reread.ok ? reread.value : { ...preview, power: 'on' }, secret, ssid)
  const handle = remember(env, { capability: WIFI, kind: 'disconnect' })
  const result = success(false, status.value, after, handle, '')
  if (JSON.stringify(result).includes(secret)) {
    return success(false, status.value, { power: 'on', ssid, ip: null, gateway: null, subnet: null }, handle, '')
  }
  return result
}

async function undoWifi(env: Env, ctx: Ctx, handle: string): Promise<NativeOsToolResult> {
  const found = lookup(env, handle, WIFI)
  if (!found.ok) return failure(ctx.dryRun, found.code, found.explanation)
  if (ctx.dryRun) {
    if (found.value.kind === 'power') {
      return success(true, null, { power: found.value.enabled ? 'on' : 'off' }, null, DRY_REASON)
    }
    return success(true, null, { ssid: null }, null, DRY_REASON)
  }
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  if (found.value.kind === 'power') {
    const wrote = await callHelper(
      env,
      ctx,
      CONNECTIVITY_HELPER_METHODS.wifiPower,
      { enabled: found.value.enabled ? 'true' : 'false' },
      () => true,
    )
    if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
    env.journal.take(handle)
    const redo = remember(env, { capability: WIFI, kind: 'power', enabled: !found.value.enabled })
    return success(false, null, { power: found.value.enabled ? 'on' : 'off' }, redo, '')
  }
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.wifiDisconnect, undefined, () => true)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
  env.journal.take(handle)
  return success(
    false,
    null,
    { ssid: null },
    null,
    'rejoining the previous network needs a credential reference, which is not retained',
  )
}

type BtArgs =
  | { action: 'status' | 'scan' }
  | { action: 'set_power'; enabled: boolean }
  | { action: 'connect' | 'disconnect' | 'pair' | 'battery'; address?: string; name?: string }
  | { action: 'undo'; handle: string }

function parseSelector(body: Record<string, unknown>): { address?: string; name?: string } | undefined {
  const hasAddress = Object.hasOwn(body, 'address')
  const hasName = Object.hasOwn(body, 'name')
  if (hasAddress === hasName) return undefined
  if (hasAddress) {
    if (!allowedKeys(body, ['action', 'address'])) return undefined
    const address = parseMac(body.address)
    if (!address) return undefined
    return { address }
  }
  if (!allowedKeys(body, ['action', 'name'])) return undefined
  const name = parseDeviceName(body.name)
  if (!name) return undefined
  return { name }
}

function parseBtArgs(input: unknown): BtArgs {
  const body = record(input)
  if (!body || typeof body.action !== 'string') throw new ArgsError()
  if (body.action === 'status' || body.action === 'scan') {
    if (!allowedKeys(body, ['action'])) throw new ArgsError()
    return { action: body.action }
  }
  if (body.action === 'set_power') {
    if (!allowedKeys(body, ['action', 'enabled']) || typeof body.enabled !== 'boolean') throw new ArgsError()
    return { action: 'set_power', enabled: body.enabled }
  }
  if (body.action === 'undo') {
    if (!allowedKeys(body, ['action', 'handle']) || typeof body.handle !== 'string') throw new ArgsError()
    return { action: 'undo', handle: body.handle }
  }
  if (body.action === 'connect' || body.action === 'disconnect' || body.action === 'pair' || body.action === 'battery') {
    const selector = parseSelector(body)
    if (!selector) throw new ArgsError()
    return { action: body.action, ...selector }
  }
  throw new ArgsError()
}

async function runBluetooth(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const args = parseBtArgs(input)
  if (args.action === 'status') {
    const status = await readBt(env, ctx)
    if (!status.ok) return finish(env, BLUETOOTH, failure(ctx.dryRun, status.code, status.explanation))
    return finish(env, BLUETOOTH, success(ctx.dryRun, null, status.value, null, READ_REASON))
  }
  if (args.action === 'scan') return finish(env, BLUETOOTH, await scanBluetooth(env, ctx))
  if (args.action === 'set_power') return finish(env, BLUETOOTH, await setBtPower(env, ctx, args.enabled))
  if (args.action === 'undo') return finish(env, BLUETOOTH, await undoBluetooth(env, ctx, args.handle))
  if (args.action === 'connect' || args.action === 'disconnect' || args.action === 'pair' || args.action === 'battery') {
    return finish(env, BLUETOOTH, await bluetoothDevice(env, ctx, args.action, { address: args.address, name: args.name }))
  }
  return finish(env, BLUETOOTH, failure(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA_REASON))
}

async function scanBluetooth(env: Env, ctx: Ctx): Promise<NativeOsToolResult> {
  const status = await readBt(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  if (status.value.power !== 'on') return failure(ctx.dryRun, 'E_DENIED', 'Bluetooth radio is off', status.value)
  const scan = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.btScan, undefined, (after) => {
    const body = record(after)
    if (!body) return undefined
    return parseDevices(body.devices)
  })
  if (!scan.ok) return failure(ctx.dryRun, scan.code, scan.explanation, status.value)
  return success(ctx.dryRun, status.value, { devices: scan.value }, null, READ_REASON)
}

async function setBtPower(env: Env, ctx: Ctx, enabled: boolean): Promise<NativeOsToolResult> {
  const status = await readBt(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  const next: Power = enabled ? 'on' : 'off'
  if (ctx.dryRun) return success(true, status.value, { ...status.value, power: next }, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  if (status.value.power === next) return success(false, status.value, status.value, null, ALREADY_REASON)
  const wrote = await callHelper(
    env,
    ctx,
    CONNECTIVITY_HELPER_METHODS.btPower,
    { enabled: enabled ? 'true' : 'false' },
    () => true,
  )
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, status.value)
  const handle = remember(env, { capability: BLUETOOTH, kind: 'power', enabled: status.value.power === 'on' })
  return success(false, status.value, { ...status.value, power: next }, handle, '')
}

async function bluetoothDevice(
  env: Env,
  ctx: Ctx,
  action: 'connect' | 'disconnect' | 'pair' | 'battery',
  selector: { address?: string; name?: string },
): Promise<NativeOsToolResult> {
  const status = await readBt(env, ctx)
  if (!status.ok) return failure(ctx.dryRun, status.code, status.explanation)
  if (status.value.power !== 'on') return failure(ctx.dryRun, 'E_DENIED', 'Bluetooth radio is off', status.value)
  const device = findDevice(status.value.devices, selector)
  if (device === 'ambiguous') return failure(ctx.dryRun, 'E_UNSUPPORTED', 'more than one paired device has that name', status.value)
  if (!device || !device.paired) {
    const explanation = action === 'battery' || action === 'disconnect' ? 'no paired device matches' : PAIRING_EXPLANATION
    return failure(ctx.dryRun, 'E_UNSUPPORTED', explanation, status.value)
  }
  if (action === 'battery') {
    const battery = await callHelper(
      env,
      ctx,
      CONNECTIVITY_HELPER_METHODS.btBattery,
      { address: device.address },
      (after) => {
        const body = record(after)
        if (!body) return undefined
        if (body.battery_percent === null) return { battery_percent: null as number | null }
        if (typeof body.battery_percent !== 'number' || !Number.isInteger(body.battery_percent)) return undefined
        if (body.battery_percent < 0 || body.battery_percent > 100) return undefined
        return { battery_percent: body.battery_percent }
      },
    )
    if (!battery.ok) return failure(ctx.dryRun, battery.code, battery.explanation, status.value)
    return success(ctx.dryRun, status.value, { address: device.address, battery_percent: battery.value.battery_percent }, null, READ_REASON)
  }
  const connecting = action === 'connect' || action === 'pair'
  if (connecting && device.connected) return success(ctx.dryRun, status.value, status.value, null, ALREADY_REASON)
  if (action === 'disconnect' && !device.connected) return success(ctx.dryRun, status.value, status.value, null, ALREADY_REASON)
  if (ctx.dryRun) {
    return success(true, status.value, { address: device.address, connected: connecting }, null, DRY_REASON)
  }
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await callHelper(
    env,
    ctx,
    connecting ? CONNECTIVITY_HELPER_METHODS.btConnect : CONNECTIVITY_HELPER_METHODS.btDisconnect,
    { address: device.address },
    () => true,
  )
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, status.value)
  const handle = remember(env, {
    capability: BLUETOOTH,
    kind: 'connection',
    address: device.address,
    connected: !connecting,
  })
  return success(false, status.value, { address: device.address, connected: connecting }, handle, '')
}

async function undoBluetooth(env: Env, ctx: Ctx, handle: string): Promise<NativeOsToolResult> {
  const found = lookup(env, handle, BLUETOOTH)
  if (!found.ok) return failure(ctx.dryRun, found.code, found.explanation)
  if (ctx.dryRun) return success(true, null, found.value, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  if (found.value.kind === 'power') {
    const wrote = await callHelper(
      env,
      ctx,
      CONNECTIVITY_HELPER_METHODS.btPower,
      { enabled: found.value.enabled ? 'true' : 'false' },
      () => true,
    )
    if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
    env.journal.take(handle)
    return success(false, null, { power: found.value.enabled ? 'on' : 'off' }, null, 'the undo was applied')
  }
  if (found.value.kind !== 'connection') return failure(false, 'E_UNSUPPORTED', 'undo handle is unknown')
  const wrote = await callHelper(
    env,
    ctx,
    found.value.connected ? CONNECTIVITY_HELPER_METHODS.btConnect : CONNECTIVITY_HELPER_METHODS.btDisconnect,
    { address: found.value.address },
    () => true,
  )
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
  env.journal.take(handle)
  return success(false, null, { address: found.value.address, connected: found.value.connected }, null, 'the undo was applied')
}

function parseHotspotArgs(input: unknown): { action: 'status' | 'enable' | 'disable' } {
  const body = record(input)
  if (!body || !allowedKeys(body, ['action'])) throw new ArgsError()
  if (body.action !== 'status' && body.action !== 'enable' && body.action !== 'disable') throw new ArgsError()
  return { action: body.action }
}

async function runHotspot(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  parseHotspotArgs(input)
  return finish(env, HOTSPOT, failure(ctx.dryRun, 'E_UNSUPPORTED', HOTSPOT_EXPLANATION))
}

type AirplaneArgs = { action: 'on' | 'off' } | { action: 'undo'; handle: string }

function parseAirplaneArgs(input: unknown): AirplaneArgs {
  const body = record(input)
  if (!body || typeof body.action !== 'string') throw new ArgsError()
  if (body.action === 'on' || body.action === 'off') {
    if (!allowedKeys(body, ['action'])) throw new ArgsError()
    return { action: body.action }
  }
  if (body.action === 'undo') {
    if (!allowedKeys(body, ['action', 'handle']) || typeof body.handle !== 'string') throw new ArgsError()
    return { action: 'undo', handle: body.handle }
  }
  throw new ArgsError()
}

function airplaneView(radios: Radio, prior: Radio): { wifi: Power; bluetooth: Power; cellular: 'absent'; prior: Radio } {
  return { wifi: radios.wifi, bluetooth: radios.bluetooth, cellular: 'absent', prior }
}

async function readRadios(env: Env, ctx: Ctx): Promise<Step<Radio>> {
  return callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.radiosRead, undefined, parseRadios)
}

async function writeRadios(env: Env, ctx: Ctx, radios: Radio): Promise<Step<true>> {
  return callHelper(
    env,
    ctx,
    CONNECTIVITY_HELPER_METHODS.radiosSet,
    { wifi: radios.wifi, bluetooth: radios.bluetooth },
    () => true,
  )
}

async function runAirplane(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const args = parseAirplaneArgs(input)
  if (args.action === 'undo') return finish(env, AIRPLANE, await undoAirplane(env, ctx, args.handle))
  if (args.action === 'off') return finish(env, AIRPLANE, await airplaneOff(env, ctx))
  return finish(env, AIRPLANE, await airplaneOn(env, ctx))
}

async function airplaneOn(env: Env, ctx: Ctx): Promise<NativeOsToolResult> {
  const read = await readRadios(env, ctx)
  if (!read.ok) return failure(ctx.dryRun, read.code, read.explanation)
  const stored = env.journal.airplane.active ? env.journal.airplane.prior : null
  const prior = stored ?? read.value
  const target: Radio = { wifi: 'off', bluetooth: 'off' }
  if (ctx.dryRun) return success(true, airplaneView(read.value, prior), airplaneView(target, prior), null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const bothOff = read.value.wifi === 'off' && read.value.bluetooth === 'off'
  if (!bothOff) {
    const wrote = await writeRadios(env, ctx, target)
    if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, airplaneView(read.value, prior))
  }
  env.journal.airplane = { active: true, prior }
  if (env.journal.airplane.active && bothOff && stored) {
    return success(false, airplaneView(read.value, prior), airplaneView(target, prior), null, 'already in airplane mode; the original radio states are unchanged')
  }
  const handle = remember(env, { capability: AIRPLANE, kind: 'leave', prior })
  return success(false, airplaneView(read.value, prior), airplaneView(target, prior), handle, '')
}

async function airplaneOff(env: Env, ctx: Ctx): Promise<NativeOsToolResult> {
  const read = await readRadios(env, ctx)
  if (!read.ok) return failure(ctx.dryRun, read.code, read.explanation)
  const prior = env.journal.airplane.prior
  if (!env.journal.airplane.active || !prior) {
    return success(ctx.dryRun, airplaneView(read.value, read.value), airplaneView(read.value, read.value), null, 'airplane mode is already off')
  }
  if (ctx.dryRun) return success(true, airplaneView(read.value, prior), airplaneView(prior, prior), null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await writeRadios(env, ctx, prior)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, airplaneView(read.value, prior))
  env.journal.airplane = { active: false, prior: null }
  const handle = remember(env, { capability: AIRPLANE, kind: 'reenter', prior })
  return success(false, airplaneView(read.value, prior), airplaneView(prior, prior), handle, '')
}

async function undoAirplane(env: Env, ctx: Ctx, handle: string): Promise<NativeOsToolResult> {
  const found = lookup(env, handle, AIRPLANE)
  if (!found.ok) return failure(ctx.dryRun, found.code, found.explanation)
  const entry = found.value
  if (entry.kind !== 'leave' && entry.kind !== 'reenter') {
    return failure(ctx.dryRun, 'E_UNSUPPORTED', 'undo handle is unknown')
  }
  const target = entry.kind === 'leave' ? entry.prior : { wifi: 'off' as const, bluetooth: 'off' as const }
  if (ctx.dryRun) return success(true, null, airplaneView(target, entry.prior), null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await writeRadios(env, ctx, target)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
  env.journal.take(handle)
  env.journal.airplane = entry.kind === 'leave' ? { active: false, prior: null } : { active: true, prior: entry.prior }
  return success(false, null, airplaneView(target, entry.prior), null, 'the undo was applied')
}

type InputArgs = { action: 'read' } | { action: 'set'; patch: InputPatch } | { action: 'undo'; handle: string }

function parseInputArgs(input: unknown): InputArgs {
  const body = record(input)
  if (!body || typeof body.action !== 'string') throw new ArgsError()
  if (body.action === 'read') {
    if (!allowedKeys(body, ['action'])) throw new ArgsError()
    return { action: 'read' }
  }
  if (body.action === 'undo') {
    if (!allowedKeys(body, ['action', 'handle']) || typeof body.handle !== 'string') throw new ArgsError()
    return { action: 'undo', handle: body.handle }
  }
  if (body.action !== 'set') throw new ArgsError()
  const fields = ['action', 'scroll', 'pointer_acceleration', 'tracking_speed', 'double_click_threshold_ms', 'keyboard_backlight']
  if (!allowedKeys(body, fields)) throw new ArgsError()
  const patch: InputPatch = {}
  if (Object.hasOwn(body, 'scroll')) {
    if (body.scroll !== 'natural' && body.scroll !== 'standard') throw new ArgsError()
    patch.scroll = body.scroll
  }
  if (Object.hasOwn(body, 'pointer_acceleration')) {
    const value = parseUnit(body.pointer_acceleration)
    if (value === undefined) throw new ArgsError()
    patch.pointer_acceleration = value
  }
  if (Object.hasOwn(body, 'tracking_speed')) {
    const value = parseUnit(body.tracking_speed)
    if (value === undefined) throw new ArgsError()
    patch.tracking_speed = value
  }
  if (Object.hasOwn(body, 'double_click_threshold_ms')) {
    const value = parseMs(body.double_click_threshold_ms)
    if (value === undefined) throw new ArgsError()
    patch.double_click_threshold_ms = value
  }
  if (Object.hasOwn(body, 'keyboard_backlight')) {
    const value = parseBacklight(body.keyboard_backlight)
    if (value === undefined) throw new ArgsError()
    patch.keyboard_backlight = value
  }
  if (Object.keys(patch).length === 0) throw new ArgsError()
  return { action: 'set', patch }
}

function inputParams(current: InputSnapshot, patch: InputPatch, useCurrent: boolean): Record<string, string> {
  const params: Record<string, string> = {}
  if (patch.scroll !== undefined && (useCurrent || patch.scroll !== current.scroll)) {
    params.scroll = useCurrent ? current.scroll : patch.scroll
  }
  if (patch.pointer_acceleration !== undefined && (useCurrent || Math.abs(patch.pointer_acceleration - current.pointer_acceleration) >= 0.001)) {
    params.pointer_acceleration = String(useCurrent ? current.pointer_acceleration : patch.pointer_acceleration)
  }
  if (patch.tracking_speed !== undefined && (useCurrent || Math.abs(patch.tracking_speed - current.tracking_speed) >= 0.001)) {
    params.tracking_speed = String(useCurrent ? current.tracking_speed : patch.tracking_speed)
  }
  if (patch.double_click_threshold_ms !== undefined && (useCurrent || patch.double_click_threshold_ms !== current.double_click_threshold_ms)) {
    params.double_click_threshold_ms = String(useCurrent ? current.double_click_threshold_ms : patch.double_click_threshold_ms)
  }
  if (patch.keyboard_backlight !== undefined && (useCurrent || patch.keyboard_backlight !== current.keyboard_backlight)) {
    const level = useCurrent ? current.keyboard_backlight : patch.keyboard_backlight
    if (level !== null) params.keyboard_backlight = String(level)
  }
  return params
}

function applyInput(current: InputSnapshot, patch: InputPatch): InputSnapshot {
  return {
    ...current,
    scroll: patch.scroll ?? current.scroll,
    pointer_acceleration: patch.pointer_acceleration ?? current.pointer_acceleration,
    tracking_speed: patch.tracking_speed ?? current.tracking_speed,
    double_click_threshold_ms: patch.double_click_threshold_ms ?? current.double_click_threshold_ms,
    keyboard_backlight: patch.keyboard_backlight ?? current.keyboard_backlight,
  }
}

async function runInput(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const args = parseInputArgs(input)
  if (args.action === 'read') {
    const read = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.inputRead, undefined, parseInputSnapshot)
    if (!read.ok) return finish(env, INPUT, failure(ctx.dryRun, read.code, read.explanation))
    return finish(env, INPUT, success(ctx.dryRun, null, read.value, null, READ_REASON))
  }
  if (args.action === 'undo') return finish(env, INPUT, await undoInput(env, ctx, args.handle))
  return finish(env, INPUT, await setInput(env, ctx, args.patch))
}

async function setInput(env: Env, ctx: Ctx, patch: InputPatch): Promise<NativeOsToolResult> {
  const read = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.inputRead, undefined, parseInputSnapshot)
  if (!read.ok) return failure(ctx.dryRun, read.code, read.explanation)
  if (patch.keyboard_backlight !== undefined && !read.value.backlight_supported) {
    return failure(ctx.dryRun, 'E_UNSUPPORTED', BACKLIGHT_EXPLANATION, read.value)
  }
  const params = inputParams(read.value, patch, false)
  const after = applyInput(read.value, patch)
  if (Object.keys(params).length === 0) {
    if (!ctx.dryRun) {
      const blocked = deniedKey(ctx)
      if (blocked) return blocked
    }
    return success(ctx.dryRun, read.value, read.value, null, ALREADY_REASON)
  }
  if (ctx.dryRun) return success(true, read.value, after, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.inputWrite, params, () => true)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation, read.value)
  const handle = remember(env, { capability: INPUT, kind: 'input', params: inputParams(read.value, patch, true) })
  return success(false, read.value, after, handle, '')
}

async function undoInput(env: Env, ctx: Ctx, handle: string): Promise<NativeOsToolResult> {
  const found = lookup(env, handle, INPUT)
  if (!found.ok) return failure(ctx.dryRun, found.code, found.explanation)
  if (found.value.kind !== 'input') return failure(ctx.dryRun, 'E_UNSUPPORTED', 'undo handle is unknown')
  if (ctx.dryRun) return success(true, null, found.value.params, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.inputWrite, found.value.params, () => true)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
  env.journal.take(handle)
  return success(false, null, found.value.params, null, 'the undo was applied')
}

type EjectArgs = { action: 'list' } | { action: 'eject'; volume: string } | { action: 'undo'; handle: string }

function parseEjectArgs(input: unknown): EjectArgs {
  const body = record(input)
  if (!body || typeof body.action !== 'string') throw new ArgsError()
  if (body.action === 'list') {
    if (!allowedKeys(body, ['action'])) throw new ArgsError()
    return { action: 'list' }
  }
  if (body.action === 'undo') {
    if (!allowedKeys(body, ['action', 'handle']) || typeof body.handle !== 'string') throw new ArgsError()
    return { action: 'undo', handle: body.handle }
  }
  if (body.action !== 'eject' || !allowedKeys(body, ['action', 'volume'])) throw new ArgsError()
  const volume = parseVolume(body.volume)
  if (!volume) throw new ArgsError()
  return { action: 'eject', volume }
}

async function runEject(env: Env, input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const args = parseEjectArgs(input)
  if (args.action === 'undo') return finish(env, EJECT, await undoEject(env, ctx, args.handle))
  const listed = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.volumes, undefined, parseLabels)
  if (!listed.ok) return finish(env, EJECT, failure(ctx.dryRun, listed.code, listed.explanation))
  if (args.action === 'list') {
    // The helper's mount point wins. Only macOS has a fixed place to fall back to.
    const volumes = listed.value.map(({ label, mount }) => ({
      label,
      mount: mount ?? (currentPlatform().os === 'darwin' ? `/Volumes/${label}` : null),
    }))
    return finish(env, EJECT, success(ctx.dryRun, null, { volumes }, null, READ_REASON))
  }
  if (!listed.value.some((row) => row.label === args.volume)) {
    return finish(env, EJECT, failure(ctx.dryRun, 'E_UNSUPPORTED', 'that volume is not mounted', { volume: args.volume }))
  }
  const blockers = await callHelper(
    env,
    ctx,
    CONNECTIVITY_HELPER_METHODS.blockers,
    { label: args.volume },
    parseBlockers,
  )
  if (!blockers.ok) return finish(env, EJECT, failure(ctx.dryRun, blockers.code, blockers.explanation, { volume: args.volume }))
  const before = { volume: args.volume, blockers: blockers.value }
  if (blockers.value.length > 0) {
    return finish(env, EJECT, failure(ctx.dryRun, 'E_DENIED', 'open files are blocking eject', before))
  }
  if (ctx.dryRun) {
    return finish(env, EJECT, success(true, before, { volume: args.volume, ejected: true, blockers: [] }, null, DRY_REASON))
  }
  const blocked = deniedKey(ctx)
  if (blocked) return finish(env, EJECT, blocked)
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.eject, { label: args.volume }, () => true)
  if (!wrote.ok) return finish(env, EJECT, failure(false, wrote.code, wrote.explanation, before))
  const handle = remember(env, { capability: EJECT, kind: 'mount', label: args.volume })
  return finish(env, EJECT, success(false, before, { volume: args.volume, ejected: true, blockers: [] }, handle, ''))
}

async function undoEject(env: Env, ctx: Ctx, handle: string): Promise<NativeOsToolResult> {
  const found = lookup(env, handle, EJECT)
  if (!found.ok) return failure(ctx.dryRun, found.code, found.explanation)
  if (found.value.kind !== 'mount') return failure(ctx.dryRun, 'E_UNSUPPORTED', 'undo handle is unknown')
  if (ctx.dryRun) return success(true, null, { volume: found.value.label, mounted: true }, null, DRY_REASON)
  const blocked = deniedKey(ctx)
  if (blocked) return blocked
  const wrote = await callHelper(env, ctx, CONNECTIVITY_HELPER_METHODS.mount, { label: found.value.label }, () => true)
  if (!wrote.ok) return failure(false, wrote.code, wrote.explanation)
  env.journal.take(handle)
  return success(false, null, { volume: found.value.label, mounted: true }, null, 'the undo was applied')
}

function schema(actions: readonly string[], properties: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: { action: { type: 'string', enum: [...actions] }, ...properties },
  }
}

function defineTool(
  env: Env,
  spec: {
    id: string
    description: string
    rungs: readonly string[]
    schema: Record<string, unknown>
    parse: (input: unknown) => unknown
    run: (input: unknown, ctx: Ctx) => Promise<NativeOsToolResult>
  },
): NativeOsTool {
  return {
    id: spec.id,
    description: spec.description,
    tier: 1,
    rungs: spec.rungs,
    dry_run: true,
    idempotency_key: spec.id,
    tier_escalation: [],
    args: {
      parse(input: unknown): unknown {
        return spec.parse(input)
      },
      toJSONSchema() {
        return spec.schema
      },
    },
    async run(input, ctx) {
      try {
        return await spec.run(input, ctx)
      } catch (error) {
        if (error instanceof ArgsError) return finish(env, spec.id, failure(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA_REASON))
        throw error
      }
    },
  }
}

export interface ConnectivityTools {
  wifi: NativeOsTool
  bluetooth: NativeOsTool
  hotspot: NativeOsTool
  airplane: NativeOsTool
  input: NativeOsTool
  eject: NativeOsTool
  all: readonly NativeOsTool[]
}

export function createConnectivityTools(deps?: ConnectivityDeps): ConnectivityTools {
  const env: Env = {
    session: deps?.session ?? sharedSession,
    broker: deps?.broker ?? unconfiguredBroker,
    log: deps?.log ?? silentLog,
    journal: createJournal(),
    seq: { n: 0 },
  }
  const wifi = defineTool(env, {
    id: WIFI,
    description: 'Read Wi-Fi status, scan networks, set radio power, or connect using a credential-broker reference.',
    rungs: ['T0'],
    schema: schema(['status', 'scan', 'set_power', 'connect', 'disconnect', 'undo']),
    parse: parseWifiArgs,
    run: (input, ctx) => runWifi(env, input, ctx),
  })
  const bluetooth = defineTool(env, {
    id: BLUETOOTH,
    description: 'Read Bluetooth status, scan, set radio power, or connect a paired device. First-time pairing of an unknown device is not available on the T0 rung.',
    rungs: ['T0', 'T4'],
    schema: schema(['status', 'scan', 'set_power', 'connect', 'disconnect', 'pair', 'battery', 'undo']),
    parse: parseBtArgs,
    run: (input, ctx) => runBluetooth(env, input, ctx),
  })
  const hotspot = defineTool(env, {
    id: HOTSPOT,
    description: 'Personal hotspot. There is no public API for it on this system; the call returns E_UNSUPPORTED.',
    rungs: ['T4'],
    schema: schema(['status', 'enable', 'disable']),
    parse: parseHotspotArgs,
    run: (input, ctx) => runHotspot(env, input, ctx),
  })
  const airplane = defineTool(env, {
    id: AIRPLANE,
    description: 'Emulate airplane mode by turning Wi-Fi and Bluetooth off, then restore the radios captured before the first on.',
    rungs: ['T0'],
    schema: schema(['on', 'off', 'undo']),
    parse: parseAirplaneArgs,
    run: (input, ctx) => runAirplane(env, input, ctx),
  })
  const input = defineTool(env, {
    id: INPUT,
    description: 'Set scroll direction, pointer acceleration, tracking speed, double-click threshold, or keyboard backlight.',
    rungs: ['T0', 'T4'],
    schema: schema(['read', 'set', 'undo']),
    parse: parseInputArgs,
    run: (raw, ctx) => runInput(env, raw, ctx),
  })
  const eject = defineTool(env, {
    id: EJECT,
    description: 'Eject a removable volume. Lists processes that block the eject and does not eject while any remain.',
    rungs: ['T0'],
    schema: schema(['list', 'eject', 'undo']),
    parse: parseEjectArgs,
    run: (raw, ctx) => runEject(env, raw, ctx),
  })
  return { wifi, bluetooth, hotspot, airplane, input, eject, all: [wifi, bluetooth, hotspot, airplane, input, eject] }
}

export function register(server: NativeOsServer, deps?: ConnectivityDeps): void {
  const tools = createConnectivityTools(deps)
  server.add(tools.wifi)
  server.add(tools.bluetooth)
  server.add(tools.hotspot)
  server.add(tools.airplane)
  server.add(tools.input)
  server.add(tools.eject)
}
