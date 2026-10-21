import { spawnHelper, type HelperSession } from '../bridge.js'
import type { NativeOsServer, NativeOsTool, NativeOsToolResult } from '../registry.js'

/**
 * SIGKILL is its own capability because a tier is fixed on the capability.
 * An action on the tier-1 launch/quit tool would run a tier-3 signal without
 * a tier-3 declaration, which is an argument lowering the tier.
 */
const KILL_UNDO = 'SIGKILL cannot be undone'
const CONFIRM_KILL = 'SIGKILL requires confirmation'
const TAINTED_KILL = 'a tainted target cannot supply a tier 3 argument without confirmation'
const SCHEMA = 'arguments do not match the schema'
const NEEDS_KEY = 'a mutation requires an idempotency key on the call'
const KEY_REUSED = 'idempotency key was already used with different arguments'
const TARGET_REFUSED = 'the target was refused'
const NOT_CONFIRMED = 'the deadline elapsed before the OS confirmed the change'
const HELPER_MISSING = 'the helper does not implement that method'
const HELPER_MISMATCH = 'helper response does not match the contract'
const HELPER_FAILED = 'helper process failed'
const HELPER_REFUSED = 'the helper refused the request'
const NOT_INSTALLED = 'the application is not installed'
const ALREADY_RUNNING = 'the application is already running'
const NOT_RUNNING = 'the application is not running'
const NO_WINDOW = 'the application has no window'
const NO_SUCH_WINDOW = 'the window does not exist'
const ALREADY_FRAMED = 'the window is already at that frame'
const ALREADY_THERE = 'the window is already in that state'
const OTHERS_MINIMIZED = 'the other windows are already minimized'
const DRY_RUN = 'dry run applies nothing'
const UNDO_UNKNOWN = 'the undo handle is unknown'
const UNDO_DONE = 'the undo was already applied'
const UNDO_APPLIED = 'the undo was applied'
const NOT_APPLIED = 'the change was not applied'
const NO_PRIOR_FOCUS = 'there was no previous focused window to restore'
const SCREEN_SMALL = 'the screen is too small for that tile'
const PARTIAL_MINIMIZE = 'some windows were minimized and then the change stopped'
const SPACE_READ = 'a virtual desktop read is not available on macOS'
const SPACE_CHANGE = 'a virtual desktop change is not available on macOS'

/** ADR-0001. No public Spaces API, and shortcut synthesis would pretend success. */
export const VIRTUAL_DESKTOP_LIMIT =
  'Virtual desktops (UC-SYS-021): keyboard-shortcut emulation only, documented as grade C.'

const RUNGS = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'] as const
const TIERS = [0, 1, 2, 3] as const
const ERRORS = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const

type Tier = (typeof TIERS)[number]
type Rung = (typeof RUNGS)[number]
type ErrorCode = (typeof ERRORS)[number]
type Ctx = { dryRun: boolean; idempotencyKey: string | undefined; signal: AbortSignal | undefined }

export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

export const TILE_PRESETS = [
  'left',
  'right',
  'top',
  'bottom',
  'top_left',
  'top_right',
  'bottom_left',
  'bottom_right',
  'left_third',
  'center_third',
  'right_third',
  'left_two_thirds',
  'right_two_thirds',
  'full',
] as const
export type TilePreset = (typeof TILE_PRESETS)[number]

const APP_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,127}$/
const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,199}$/
const WINDOW_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const UNDO_ID = /^undo-[1-9][0-9]{0,8}$/
const SECRET_KEY = /^(password|passwd|secret|token|api_key|apikey|authorization|screenshot|file_body|filebody|image_base64|credentials)$/i
const COORD_MIN = -100_000
const COORD_MAX = 100_000
const SIZE_MAX = 100_000

interface AppSnapshot {
  installed: boolean
  running: boolean
  pid: number | null
  windows: WindowSnapshot[]
}

interface WindowSnapshot {
  id: string
  app: string
  frame: Rect
  minimized: boolean
  fullscreen: boolean
  maximized: boolean
  focused: boolean
}

interface Flags {
  minimized: boolean
  fullscreen: boolean
  maximized: boolean
  focused: boolean
}

type LaunchAct = { action: 'launch' | 'term'; app: string; bundle_id?: string }
type KillAct = { app: string; bundle_id?: string; confirmed?: boolean; tainted?: boolean }
type TileAct = { window_id: string; preset?: TilePreset; screen?: Rect; frame?: Rect }
type FocusAction = 'focus' | 'minimize' | 'restore' | 'maximize' | 'fullscreen' | 'minimize_others'
type FocusAct = { action: FocusAction; window_id?: string; app?: string; screen?: Rect }

type JournalEntry =
  | { used: boolean; kind: 'app'; action: 'launch' | 'term'; app: string; bundleId?: string }
  | { used: boolean; kind: 'frames'; windows: WindowSnapshot[] }
  | { used: boolean; kind: 'focus'; windowId: string }

export interface AppsBridge {
  call(request: {
    id: string
    method: string
    params?: Record<string, string>
    dry_run?: boolean
  }): Promise<NativeOsToolResult>
}

function unconfigured(request: { dry_run?: boolean }): NativeOsToolResult {
  return {
    ok: false,
    dry_run: request.dry_run === true,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: HELPER_MISSING,
    error: { code: 'E_UNSUPPORTED', explanation: HELPER_MISSING },
  }
}

let liveSession: { key: string; session: HelperSession } | undefined

function closeLiveSession(): void {
  liveSession?.session.close()
  liveSession = undefined
}

/**
 * Default bridge. With OMNIS_MACOS_HELPER unset it returns E_UNSUPPORTED and spawns nothing.
 * With it set, calls go to one long-lived helper session; OMNIS_APPS_FIXTURE, when set, is
 * forwarded so the helper serves fixture state instead of touching the OS.
 */
const disconnected: AppsBridge = {
  async call(request) {
    const binary = process.env.OMNIS_MACOS_HELPER
    if (!binary) return unconfigured(request)
    const fixture = process.env.OMNIS_APPS_FIXTURE
    const key = `${binary}\0${fixture ?? ''}`
    if (liveSession?.key !== key) {
      closeLiveSession()
      liveSession = {
        key,
        session: spawnHelper({ binary, timeoutMs: 20_000, ...(fixture ? { env: { OMNIS_APPS_FIXTURE: fixture } } : {}) }),
      }
    }
    return liveSession.session.call(request)
  },
}

let bridge: AppsBridge = disconnected
let undoCounter = 0
let callCounter = 0
const journal = new Map<string, JournalEntry>()
const cache = new Map<string, { argsJson: string; result: NativeOsToolResult }>()

export function bindAppsBridge(next: AppsBridge | null): void {
  bridge = next ?? disconnected
}

export function resetAppsForTests(): void {
  closeLiveSession()
  bridge = disconnected
  undoCounter = 0
  callCounter = 0
  journal.clear()
  cache.clear()
}

function scrubString(value: string): string {
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted]')
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[redacted]')
}

function scrubValue(value: unknown): unknown {
  if (typeof value === 'string') return scrubString(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => scrubValue(item))
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (SECRET_KEY.test(key)) continue
    out[key] = scrubValue(inner)
  }
  return out
}

function refusedTarget(value: string): boolean {
  return scrubString(value) !== value
}

function containsSecret(value: unknown): boolean {
  if (typeof value === 'string') return refusedTarget(value)
  if (Array.isArray(value)) return value.some((item) => containsSecret(item))
  if (typeof value !== 'object' || value === null) return false
  return Object.values(value).some((item) => containsSecret(item))
}

function failed(
  dryRun: boolean,
  code: ErrorCode,
  explanation: string,
  before: unknown = null,
  reason = NOT_APPLIED,
): NativeOsToolResult {
  const text = scrubString(explanation)
  return {
    ok: false,
    dry_run: dryRun,
    before: scrubValue(before),
    after: null,
    undo_handle: null,
    undo_unavailable_reason: reason,
    error: { code, explanation: text.length > 0 ? text : HELPER_REFUSED },
  }
}

function preview(before: unknown, after: unknown, reason = DRY_RUN): NativeOsToolResult {
  return {
    ok: true,
    dry_run: true,
    before: scrubValue(before),
    after: scrubValue(after),
    undo_handle: null,
    undo_unavailable_reason: reason,
  }
}

function applied(before: unknown, after: unknown, undoHandle: string): NativeOsToolResult {
  return {
    ok: true,
    dry_run: false,
    before: scrubValue(before),
    after: scrubValue(after),
    undo_handle: undoHandle,
  }
}

function unchanged(dryRun: boolean, state: unknown, reason: string): NativeOsToolResult {
  const clean = scrubValue(state)
  return {
    ok: true,
    dry_run: dryRun,
    before: clean,
    after: clean,
    undo_handle: null,
    undo_unavailable_reason: reason,
  }
}

function irreversible(dryRun: boolean, before: unknown, after: unknown): NativeOsToolResult {
  return {
    ok: true,
    dry_run: dryRun,
    before: scrubValue(before),
    after: scrubValue(after),
    undo_handle: null,
    undo_unavailable_reason: KILL_UNDO,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function isCoord(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= COORD_MIN && value <= COORD_MAX
}

function isSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= SIZE_MAX
}

function parseRect(value: unknown): Rect | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['x', 'y', 'width', 'height'])) return undefined
  if (!isCoord(value.x) || !isCoord(value.y) || !isSize(value.width) || !isSize(value.height)) return undefined
  return { x: value.x, y: value.y, width: value.width, height: value.height }
}

function isAppName(value: unknown): value is string {
  return typeof value === 'string' && APP_NAME.test(value)
}

function isBundle(value: unknown): value is string {
  return typeof value === 'string' && BUNDLE_ID.test(value)
}

function isWindowId(value: unknown): value is string {
  return typeof value === 'string' && WINDOW_ID.test(value)
}

function isPreset(value: unknown): value is TilePreset {
  return typeof value === 'string' && (TILE_PRESETS as readonly string[]).includes(value)
}

/**
 * Remainder pixels go to the last pieces so the spans abut and sum to `size`.
 * A 101px screen is 50 + 51, not two truncated halves with a gap.
 */
function span(size: number, index: number, count: number): { start: number; length: number } {
  const base = Math.floor(size / count)
  const extra = size - base * count
  const lengthAt = (i: number): number => base + (i >= count - extra ? 1 : 0)
  let start = 0
  for (let i = 0; i < index; i += 1) start += lengthAt(i)
  return { start, length: lengthAt(index) }
}

function positive(rect: Rect): Rect | undefined {
  if (rect.width < 1 || rect.height < 1) return undefined
  return rect
}

function piece(screen: Rect, column: number, columns: number, row: number, rows: number): Rect | undefined {
  const width = span(screen.width, column, columns)
  const height = span(screen.height, row, rows)
  return positive({
    x: screen.x + width.start,
    y: screen.y + height.start,
    width: width.length,
    height: height.length,
  })
}

export function tileRect(screen: Rect, preset: TilePreset): Rect | undefined {
  if (!isCoord(screen.x) || !isCoord(screen.y) || !isSize(screen.width) || !isSize(screen.height)) return undefined
  switch (preset) {
    case 'full':
      return { x: screen.x, y: screen.y, width: screen.width, height: screen.height }
    case 'left':
      return piece(screen, 0, 2, 0, 1)
    case 'right':
      return piece(screen, 1, 2, 0, 1)
    case 'top':
      return piece(screen, 0, 1, 0, 2)
    case 'bottom':
      return piece(screen, 0, 1, 1, 2)
    case 'top_left':
      return piece(screen, 0, 2, 0, 2)
    case 'top_right':
      return piece(screen, 1, 2, 0, 2)
    case 'bottom_left':
      return piece(screen, 0, 2, 1, 2)
    case 'bottom_right':
      return piece(screen, 1, 2, 1, 2)
    case 'left_third':
      return piece(screen, 0, 3, 0, 1)
    case 'center_third':
      return piece(screen, 1, 3, 0, 1)
    case 'right_third':
      return piece(screen, 2, 3, 0, 1)
    case 'left_two_thirds': {
      const first = span(screen.width, 0, 3)
      const second = span(screen.width, 1, 3)
      if (first.length < 1 || second.length < 1) return undefined
      return { x: screen.x, y: screen.y, width: first.length + second.length, height: screen.height }
    }
    case 'right_two_thirds': {
      const first = span(screen.width, 0, 3)
      const second = span(screen.width, 1, 3)
      const third = span(screen.width, 2, 3)
      if (first.length < 1 || second.length < 1 || third.length < 1) return undefined
      return { x: screen.x + first.length, y: screen.y, width: second.length + third.length, height: screen.height }
    }
    default:
      return undefined
  }
}

function sameRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

function appState(app: string, snap: AppSnapshot): { app: string; installed: boolean; running: boolean; pid: number | null } {
  return { app, installed: snap.installed, running: snap.running, pid: snap.pid }
}

function windowState(window: WindowSnapshot): {
  window_id: string
  app: string
  frame: Rect
  minimized: boolean
  fullscreen: boolean
  maximized: boolean
  focused: boolean
} {
  return {
    window_id: window.id,
    app: window.app,
    frame: { x: window.frame.x, y: window.frame.y, width: window.frame.width, height: window.frame.height },
    minimized: window.minimized,
    fullscreen: window.fullscreen,
    maximized: window.maximized,
    focused: window.focused,
  }
}

function isToolResult(value: unknown): value is NativeOsToolResult {
  if (!isRecord(value)) return false
  if (typeof value.ok !== 'boolean' || typeof value.dry_run !== 'boolean') return false
  if (!('before' in value) || !('after' in value) || !('undo_handle' in value)) return false
  const handle = value.undo_handle
  const reason = value.undo_unavailable_reason
  if (handle === null) {
    if (typeof reason !== 'string' || reason.length === 0) return false
  } else if (typeof handle !== 'string' || handle.length === 0 || reason !== undefined) {
    return false
  }
  if (value.ok && value.error !== undefined) return false
  if (!value.ok) {
    if (!isRecord(value.error)) return false
    if (typeof value.error.code !== 'string' || !(ERRORS as readonly string[]).includes(value.error.code)) return false
    if (typeof value.error.explanation !== 'string' || value.error.explanation.length === 0) return false
  }
  return true
}

async function callBridge(
  method: string,
  params: Record<string, string> | undefined,
  dryRun: boolean,
): Promise<NativeOsToolResult> {
  callCounter += 1
  try {
    const result = await bridge.call({ id: `apps-${callCounter}`, method, params, dry_run: dryRun })
    if (!isToolResult(result)) return failed(dryRun, 'E_UNSUPPORTED', HELPER_MISMATCH)
    return result
  } catch {
    return failed(dryRun, 'E_UNSUPPORTED', HELPER_FAILED)
  }
}

function bridgeFailure(dryRun: boolean, result: NativeOsToolResult): NativeOsToolResult {
  const code = result.error?.code
  if (code !== 'E_UNSUPPORTED' && code !== 'E_DENIED' && code !== 'E_TIMEOUT' && code !== 'E_PARTIAL') {
    return failed(dryRun, 'E_UNSUPPORTED', HELPER_MISMATCH)
  }
  return failed(dryRun, code, result.error?.explanation ?? HELPER_REFUSED)
}

function aborted(ctx: Ctx): NativeOsToolResult | undefined {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', NOT_CONFIRMED)
  return undefined
}

function usableKey(key: string | undefined): boolean {
  return typeof key === 'string' && key.length > 0 && key.length <= 200 && !refusedTarget(key)
}

function canonical(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return JSON.stringify(value) ?? 'null'
  }
  if (typeof value !== 'object') return 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

async function withIdempotency(
  toolId: string,
  args: unknown,
  ctx: Ctx,
  requireKey: boolean,
  execute: () => Promise<NativeOsToolResult>,
): Promise<NativeOsToolResult> {
  if (requireKey && !ctx.dryRun && !usableKey(ctx.idempotencyKey)) {
    if (typeof ctx.idempotencyKey === 'string' && (ctx.idempotencyKey.length > 200 || refusedTarget(ctx.idempotencyKey))) {
      return failed(false, 'E_DENIED', TARGET_REFUSED)
    }
    return failed(false, 'E_UNSUPPORTED', NEEDS_KEY)
  }
  const rawKey = ctx.idempotencyKey
  const key = typeof rawKey === 'string' && usableKey(rawKey) ? rawKey : undefined
  const argsJson = canonical(args)
  const cacheId = key ? `${toolId}\0${ctx.dryRun ? 'dry' : 'live'}\0${key}` : undefined
  if (cacheId) {
    const cached = cache.get(cacheId)
    if (cached) {
      if (cached.argsJson !== argsJson) return failed(ctx.dryRun, 'E_DENIED', KEY_REUSED)
      return structuredClone(cached.result)
    }
  }
  const result = await execute()
  if (cacheId && result.error?.code !== 'E_TIMEOUT') {
    cache.set(cacheId, { argsJson, result: structuredClone(result) })
  }
  return result
}

function nextUndo(): string {
  undoCounter += 1
  return `undo-${undoCounter}`
}

function appParams(args: { app: string; bundle_id?: string }): Record<string, string> {
  const params: Record<string, string> = { app: args.app }
  if (args.bundle_id !== undefined) params.bundle_id = args.bundle_id
  return params
}

function frameParams(windowId: string, frame: Rect, flags: Flags): Record<string, string> {
  return {
    window_id: windowId,
    x: String(frame.x),
    y: String(frame.y),
    width: String(frame.width),
    height: String(frame.height),
    minimized: flags.minimized ? 'true' : 'false',
    fullscreen: flags.fullscreen ? 'true' : 'false',
    maximized: flags.maximized ? 'true' : 'false',
    focused: flags.focused ? 'true' : 'false',
  }
}

function parsePid(value: unknown, running: boolean): number | null | undefined {
  if (!running) return value === null ? null : undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 1_000_000_000) return undefined
  return value
}

function parseWindow(value: unknown): WindowSnapshot | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['id', 'app', 'frame', 'minimized', 'fullscreen', 'maximized', 'focused'])) {
    return undefined
  }
  const frame = parseRect(value.frame)
  if (!frame || !isWindowId(value.id) || !isAppName(value.app)) return undefined
  if (typeof value.minimized !== 'boolean' || typeof value.fullscreen !== 'boolean') return undefined
  if (typeof value.maximized !== 'boolean' || typeof value.focused !== 'boolean') return undefined
  return {
    id: value.id,
    app: value.app,
    frame,
    minimized: value.minimized,
    fullscreen: value.fullscreen,
    maximized: value.maximized,
    focused: value.focused,
  }
}

function parseAppSnapshot(value: unknown): AppSnapshot | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['installed', 'running', 'pid', 'windows'])) return undefined
  if (typeof value.installed !== 'boolean' || typeof value.running !== 'boolean' || !Array.isArray(value.windows)) {
    return undefined
  }
  if (value.windows.length > 64) return undefined
  const pid = parsePid(value.pid, value.running)
  if (pid === undefined) return undefined
  const windows: WindowSnapshot[] = []
  for (const item of value.windows) {
    const window = parseWindow(item)
    if (!window) return undefined
    windows.push(window)
  }
  return { installed: value.installed, running: value.running, pid, windows }
}

function parseInspect(value: unknown): { window: WindowSnapshot; focusedId: string | null } | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['window', 'focused_id'])) return undefined
  const window = parseWindow(value.window)
  if (!window) return undefined
  if (value.focused_id !== null && !isWindowId(value.focused_id)) return undefined
  return { window, focusedId: value.focused_id }
}

function parseWindowList(value: unknown): { windows: WindowSnapshot[]; focusedId: string | null } | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['windows', 'focused_id'])) return undefined
  if (!Array.isArray(value.windows) || value.windows.length > 64) return undefined
  if (value.focused_id !== null && !isWindowId(value.focused_id)) return undefined
  const windows: WindowSnapshot[] = []
  for (const item of value.windows) {
    const window = parseWindow(item)
    if (!window) return undefined
    windows.push(window)
  }
  return { windows, focusedId: value.focused_id }
}

async function inspectApp(args: { app: string; bundle_id?: string }, dryRun: boolean) {
  const result = await callBridge('apps.inspect', appParams(args), dryRun)
  if (!result.ok) return { ok: false as const, error: bridgeFailure(dryRun, result) }
  const snap = parseAppSnapshot(result.after)
  if (!snap) return { ok: false as const, error: failed(dryRun, 'E_UNSUPPORTED', HELPER_MISMATCH) }
  return { ok: true as const, snap }
}

async function inspectWindow(windowId: string, dryRun: boolean) {
  const result = await callBridge('windows.inspect', { window_id: windowId }, dryRun)
  if (!result.ok) return { ok: false as const, error: bridgeFailure(dryRun, result) }
  const parsed = parseInspect(result.after)
  if (!parsed) return { ok: false as const, error: failed(dryRun, 'E_UNSUPPORTED', HELPER_MISMATCH) }
  return { ok: true as const, ...parsed }
}

async function listWindows(dryRun: boolean) {
  const result = await callBridge('windows.list', undefined, dryRun)
  if (!result.ok) return { ok: false as const, error: bridgeFailure(dryRun, result) }
  const parsed = parseWindowList(result.after)
  if (!parsed) return { ok: false as const, error: failed(dryRun, 'E_UNSUPPORTED', HELPER_MISMATCH) }
  return { ok: true as const, ...parsed }
}

async function changeApp(action: 'launch' | 'term', args: LaunchAct, ctx: Ctx, journalUndo: boolean): Promise<NativeOsToolResult> {
  const inspected = await inspectApp(args, ctx.dryRun)
  if (!inspected.ok) return inspected.error
  const before = appState(args.app, inspected.snap)
  if (!inspected.snap.installed) return failed(ctx.dryRun, 'E_UNSUPPORTED', NOT_INSTALLED, before)
  if (action === 'launch' && inspected.snap.running) return unchanged(ctx.dryRun, before, ALREADY_RUNNING)
  if (action === 'term' && !inspected.snap.running) return unchanged(ctx.dryRun, before, NOT_RUNNING)
  const afterPlan =
    action === 'launch'
      ? { app: args.app, installed: true, running: true, pid: null }
      : { app: args.app, installed: true, running: false, pid: null }
  if (ctx.dryRun) return preview(before, afterPlan)
  const result = await callBridge(action === 'launch' ? 'apps.launch' : 'apps.term', appParams(args), false)
  if (!result.ok) return bridgeFailure(false, result)
  const snap = parseAppSnapshot(result.after)
  const confirmed =
    snap !== undefined && (action === 'launch' ? snap.running && snap.pid !== null : !snap.running && snap.pid === null)
  if (!snap || !confirmed) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED, before)
  const after = appState(args.app, snap)
  if (!journalUndo) {
    return {
      ok: true,
      dry_run: false,
      before: scrubValue(before),
      after: scrubValue(after),
      undo_handle: null,
      undo_unavailable_reason: UNDO_APPLIED,
    }
  }
  const handle = nextUndo()
  const reverse = action === 'launch' ? 'term' : 'launch'
  if (args.bundle_id !== undefined) {
    journal.set(handle, { used: false, kind: 'app', action: reverse, app: args.app, bundleId: args.bundle_id })
  } else {
    journal.set(handle, { used: false, kind: 'app', action: reverse, app: args.app })
  }
  return applied(before, after, handle)
}

async function restoreFrames(windows: WindowSnapshot[]): Promise<NativeOsToolResult | undefined> {
  for (const window of windows) {
    const flags: Flags = {
      minimized: window.minimized,
      fullscreen: window.fullscreen,
      maximized: window.maximized,
      focused: window.focused,
    }
    const result = await callBridge('windows.set_frame', frameParams(window.id, window.frame, flags), false)
    if (!result.ok) return bridgeFailure(false, result)
    const snap = parseWindow(result.after)
    if (!snap || !sameWindow(snap, window)) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED, windowState(window))
  }
  return undefined
}

function sameWindow(actual: WindowSnapshot, expected: WindowSnapshot): boolean {
  return (
    actual.id === expected.id &&
    actual.app === expected.app &&
    actual.minimized === expected.minimized &&
    actual.fullscreen === expected.fullscreen &&
    actual.maximized === expected.maximized &&
    actual.focused === expected.focused &&
    sameRect(actual.frame, expected.frame)
  )
}

async function applyUndo(entry: JournalEntry, ctx: Ctx): Promise<NativeOsToolResult> {
  if (entry.kind === 'app') {
    const args: LaunchAct = { action: entry.action, app: entry.app }
    if (entry.bundleId !== undefined) args.bundle_id = entry.bundleId
    const result = await changeApp(entry.action, args, ctx, false)
    if (result.ok) entry.used = true
    return result
  }
  if (entry.kind === 'focus') {
    const result = await callBridge('windows.focus', { window_id: entry.windowId, action: 'focus' }, false)
    if (!result.ok) return bridgeFailure(false, result)
    const snap = parseWindow(result.after)
    if (!snap || snap.id !== entry.windowId || !snap.focused) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED)
    entry.used = true
    return {
      ok: true,
      dry_run: false,
      before: null,
      after: scrubValue(windowState(snap)),
      undo_handle: null,
      undo_unavailable_reason: UNDO_APPLIED,
    }
  }
  const failure = await restoreFrames(entry.windows)
  if (failure) return failure
  entry.used = true
  return {
    ok: true,
    dry_run: false,
    before: scrubValue(entry.windows.map((window) => windowState(window))),
    after: scrubValue(entry.windows.map((window) => windowState(window))),
    undo_handle: null,
    undo_unavailable_reason: UNDO_APPLIED,
  }
}

async function undo(handle: string, ctx: Ctx): Promise<NativeOsToolResult> {
  const entry = journal.get(handle)
  if (!entry) return failed(ctx.dryRun, 'E_UNSUPPORTED', UNDO_UNKNOWN)
  if (ctx.dryRun) return preview({ undo_handle: handle }, { undo_handle: handle })
  if (entry.used) return unchanged(false, { undo_handle: handle }, UNDO_DONE)
  return applyUndo(entry, ctx)
}

function parseUndo(value: Record<string, unknown>): string | undefined {
  if (!onlyKeys(value, ['undo_handle']) || !('undo_handle' in value)) return undefined
  return typeof value.undo_handle === 'string' && UNDO_ID.test(value.undo_handle) ? value.undo_handle : undefined
}

function parseLaunch(input: unknown): { undo_handle: string } | LaunchAct | undefined {
  if (!isRecord(input)) return undefined
  if ('undo_handle' in input) {
    const handle = parseUndo(input)
    return handle ? { undo_handle: handle } : undefined
  }
  if (!onlyKeys(input, ['action', 'app', 'bundle_id']) || (input.action !== 'launch' && input.action !== 'term')) return undefined
  if (!isAppName(input.app)) return undefined
  if (input.bundle_id !== undefined && !isBundle(input.bundle_id)) return undefined
  const parsed: LaunchAct = { action: input.action, app: input.app }
  if (typeof input.bundle_id === 'string') parsed.bundle_id = input.bundle_id
  return parsed
}

function parseKill(input: unknown): KillAct | undefined {
  if (!isRecord(input) || !onlyKeys(input, ['app', 'bundle_id', 'confirmed', 'tainted'])) return undefined
  if (!isAppName(input.app)) return undefined
  if (input.bundle_id !== undefined && !isBundle(input.bundle_id)) return undefined
  if ('confirmed' in input && typeof input.confirmed !== 'boolean') return undefined
  if ('tainted' in input && typeof input.tainted !== 'boolean') return undefined
  const parsed: KillAct = { app: input.app }
  if (typeof input.bundle_id === 'string') parsed.bundle_id = input.bundle_id
  if (typeof input.confirmed === 'boolean') parsed.confirmed = input.confirmed
  if (typeof input.tainted === 'boolean') parsed.tainted = input.tainted
  return parsed
}

function parseTile(input: unknown): { undo_handle: string } | TileAct | undefined {
  if (!isRecord(input)) return undefined
  if ('undo_handle' in input) {
    const handle = parseUndo(input)
    return handle ? { undo_handle: handle } : undefined
  }
  if (!isWindowId(input.window_id)) return undefined
  const preset = input.preset !== undefined
  const frame = input.frame !== undefined
  if (preset === frame) return undefined
  if (preset) {
    if (!onlyKeys(input, ['window_id', 'preset', 'screen']) || !isPreset(input.preset)) return undefined
    const screen = parseRect(input.screen)
    if (!screen) return undefined
    return { window_id: input.window_id, preset: input.preset, screen }
  }
  if (!onlyKeys(input, ['window_id', 'frame'])) return undefined
  const explicit = parseRect(input.frame)
  if (!explicit) return undefined
  return { window_id: input.window_id, frame: explicit }
}

function parseFocus(input: unknown): { undo_handle: string } | FocusAct | undefined {
  if (!isRecord(input)) return undefined
  if ('undo_handle' in input) {
    const handle = parseUndo(input)
    return handle ? { undo_handle: handle } : undefined
  }
  const actions: readonly string[] = ['focus', 'minimize', 'restore', 'maximize', 'fullscreen', 'minimize_others']
  if (typeof input.action !== 'string' || !actions.includes(input.action)) return undefined
  const action = input.action as FocusAction
  const needsScreen = action === 'maximize' || action === 'fullscreen'
  const allowed = needsScreen ? ['action', 'window_id', 'app', 'screen'] : ['action', 'window_id', 'app']
  if (!onlyKeys(input, allowed)) return undefined
  const hasWindow = input.window_id !== undefined
  const hasApp = input.app !== undefined
  if (hasWindow === hasApp) return undefined
  if (hasWindow && !isWindowId(input.window_id)) return undefined
  if (hasApp && !isAppName(input.app)) return undefined
  const parsed: FocusAct = { action }
  if (typeof input.window_id === 'string') parsed.window_id = input.window_id
  if (typeof input.app === 'string') parsed.app = input.app
  if (needsScreen) {
    const screen = parseRect(input.screen)
    if (!screen) return undefined
    parsed.screen = screen
  }
  return parsed
}

function parseDesktopId(value: unknown): string | undefined {
  return isWindowId(value) ? value : undefined
}

function parseLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !APP_NAME.test(value)) return undefined
  return value
}

async function runLaunch(input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const early = aborted(ctx)
  if (early) return early
  const parsed = parseLaunch(input)
  if (!parsed) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
  if (containsSecret(parsed)) return failed(ctx.dryRun, 'E_DENIED', TARGET_REFUSED)
  if ('undo_handle' in parsed) return withIdempotency('native.app.launch_quit', parsed, ctx, true, () => undo(parsed.undo_handle, ctx))
  return withIdempotency('native.app.launch_quit', parsed, ctx, true, () => changeApp(parsed.action, parsed, ctx, true))
}

async function performKill(args: KillAct, ctx: Ctx): Promise<NativeOsToolResult> {
  const inspected = await inspectApp(args, ctx.dryRun)
  if (!inspected.ok) return inspected.error
  const before = appState(args.app, inspected.snap)
  if (!inspected.snap.installed) return failed(ctx.dryRun, 'E_UNSUPPORTED', NOT_INSTALLED, before)
  if (!inspected.snap.running) return unchanged(ctx.dryRun, before, NOT_RUNNING)
  const after = { app: args.app, installed: true, running: false, pid: null }
  if (ctx.dryRun) return irreversible(true, before, after)
  const result = await callBridge('apps.kill', appParams(args), false)
  if (!result.ok) return bridgeFailure(false, result)
  const snap = parseAppSnapshot(result.after)
  if (!snap || snap.running || snap.pid !== null) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED, before)
  return irreversible(false, before, appState(args.app, snap))
}

async function runKill(input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const early = aborted(ctx)
  if (early) return early
  const parsed = parseKill(input)
  if (!parsed) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
  if (containsSecret(parsed)) return failed(ctx.dryRun, 'E_DENIED', TARGET_REFUSED)
  // Checked before the bridge and before the idempotency cache, so a refusal cannot send SIGKILL.
  if (parsed.tainted === true && parsed.confirmed !== true) return failed(ctx.dryRun, 'E_DENIED', TAINTED_KILL)
  if (!ctx.dryRun && parsed.confirmed !== true) return failed(false, 'E_DENIED', CONFIRM_KILL)
  return withIdempotency('native.app.kill', parsed, ctx, true, () => performKill(parsed, ctx))
}

function plannedFrame(window: WindowSnapshot, frame: Rect): WindowSnapshot {
  return {
    ...window,
    frame,
    minimized: false,
    fullscreen: false,
    maximized: false,
  }
}

async function performTile(args: TileAct, rect: Rect, ctx: Ctx): Promise<NativeOsToolResult> {
  const inspected = await inspectWindow(args.window_id, ctx.dryRun)
  if (!inspected.ok) return inspected.error
  const current = inspected.window
  const next = plannedFrame(current, rect)
  if (sameWindow(current, next)) return unchanged(ctx.dryRun, windowState(current), ALREADY_FRAMED)
  if (ctx.dryRun) return preview(windowState(current), windowState(next))
  const flags: Flags = { minimized: false, fullscreen: false, maximized: false, focused: current.focused }
  const result = await callBridge('windows.set_frame', frameParams(current.id, rect, flags), false)
  if (!result.ok) return bridgeFailure(false, result)
  const snap = parseWindow(result.after)
  if (!snap || !sameWindow(snap, next)) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED, windowState(current))
  const handle = nextUndo()
  journal.set(handle, { used: false, kind: 'frames', windows: [current] })
  return applied(windowState(current), windowState(snap), handle)
}

async function runTile(input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const early = aborted(ctx)
  if (early) return early
  const parsed = parseTile(input)
  if (!parsed) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
  if (containsSecret(parsed)) return failed(ctx.dryRun, 'E_DENIED', TARGET_REFUSED)
  if ('undo_handle' in parsed) return withIdempotency('native.window.tile', parsed, ctx, true, () => undo(parsed.undo_handle, ctx))
  const rect = parsed.frame ?? (parsed.screen && parsed.preset ? tileRect(parsed.screen, parsed.preset) : undefined)
  if (!rect) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCREEN_SMALL)
  return withIdempotency('native.window.tile', parsed, ctx, true, () => performTile(parsed, rect, ctx))
}

async function resolveWindow(args: FocusAct, dryRun: boolean) {
  if (args.window_id) return inspectWindow(args.window_id, dryRun)
  const listed = await listWindows(dryRun)
  if (!listed.ok) return listed
  const mine = listed.windows.filter((window) => window.app === args.app)
  const window = mine.find((item) => item.focused) ?? mine[0]
  if (!window) return { ok: false as const, error: failed(dryRun, 'E_UNSUPPORTED', NO_WINDOW) }
  return { ok: true as const, window, focusedId: listed.focusedId }
}

function expectedFocus(window: WindowSnapshot, args: FocusAct): WindowSnapshot | undefined {
  if (args.action === 'focus') return { ...window, focused: true, minimized: false }
  if (args.action === 'minimize') return { ...window, minimized: true, focused: false }
  if (args.action === 'restore') return { ...window, minimized: false, fullscreen: false, maximized: false }
  if (!args.screen) return undefined
  if (args.action === 'maximize') {
    return { ...window, frame: args.screen, minimized: false, fullscreen: false, maximized: true }
  }
  return { ...window, frame: args.screen, minimized: false, fullscreen: true, maximized: false }
}

async function performFocus(args: FocusAct, ctx: Ctx): Promise<NativeOsToolResult> {
  if (args.action === 'minimize_others') return minimizeOthers(args, ctx)
  const resolved = await resolveWindow(args, ctx.dryRun)
  if (!resolved.ok) return resolved.error
  const current = resolved.window
  const next = expectedFocus(current, args)
  if (!next) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
  if (sameWindow(current, next)) return unchanged(ctx.dryRun, windowState(current), ALREADY_THERE)
  if (ctx.dryRun) return preview(windowState(current), windowState(next))
  const params: Record<string, string> = { window_id: current.id, action: args.action }
  if (args.screen && (args.action === 'maximize' || args.action === 'fullscreen')) {
    params.x = String(args.screen.x)
    params.y = String(args.screen.y)
    params.width = String(args.screen.width)
    params.height = String(args.screen.height)
  }
  const result = await callBridge('windows.focus', params, false)
  if (!result.ok) return bridgeFailure(false, result)
  const snap = parseWindow(result.after)
  if (!snap || !sameWindow(snap, next)) return failed(false, 'E_TIMEOUT', NOT_CONFIRMED, windowState(current))
  if (args.action === 'focus') {
    const previous = resolved.focusedId
    if (!previous || previous === current.id) {
      return {
        ok: true,
        dry_run: false,
        before: scrubValue(windowState(current)),
        after: scrubValue(windowState(snap)),
        undo_handle: null,
        undo_unavailable_reason: NO_PRIOR_FOCUS,
      }
    }
    const handle = nextUndo()
    journal.set(handle, { used: false, kind: 'focus', windowId: previous })
    return applied(windowState(current), windowState(snap), handle)
  }
  const handle = nextUndo()
  journal.set(handle, { used: false, kind: 'frames', windows: [current] })
  return applied(windowState(current), windowState(snap), handle)
}

async function minimizeOthers(args: FocusAct, ctx: Ctx): Promise<NativeOsToolResult> {
  const listed = await listWindows(ctx.dryRun)
  if (!listed.ok) return listed.error
  const keep = new Set<string>()
  if (args.window_id) {
    if (!listed.windows.some((window) => window.id === args.window_id)) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', NO_SUCH_WINDOW)
    }
    keep.add(args.window_id)
  } else if (args.app) {
    const mine = listed.windows.filter((window) => window.app === args.app)
    if (mine.length === 0) return failed(ctx.dryRun, 'E_UNSUPPORTED', NO_WINDOW)
    for (const window of mine) keep.add(window.id)
  }
  const todo = listed.windows.filter((window) => !keep.has(window.id) && !window.minimized)
  if (todo.length === 0) return unchanged(ctx.dryRun, listed.windows.map((window) => windowState(window)), OTHERS_MINIMIZED)
  const afterPlan = todo.map((window) => windowState({ ...window, minimized: true, focused: false }))
  if (ctx.dryRun) return preview(todo.map((window) => windowState(window)), afterPlan)
  const done: WindowSnapshot[] = []
  for (const window of todo) {
    const result = await callBridge('windows.focus', { window_id: window.id, action: 'minimize' }, false)
    if (!result.ok || !parseWindow(result.after)?.minimized) {
      if (done.length === 0) {
        return result.ok ? failed(false, 'E_TIMEOUT', NOT_CONFIRMED) : bridgeFailure(false, result)
      }
      const handle = nextUndo()
      journal.set(handle, { used: false, kind: 'frames', windows: done })
      return {
        ok: false,
        dry_run: false,
        before: scrubValue(todo.map((item) => windowState(item))),
        after: scrubValue(done.map((item) => windowState({ ...item, minimized: true, focused: false }))),
        undo_handle: handle,
        error: { code: 'E_PARTIAL', explanation: PARTIAL_MINIMIZE },
      }
    }
    done.push(window)
  }
  const handle = nextUndo()
  journal.set(handle, { used: false, kind: 'frames', windows: done })
  return applied(todo.map((window) => windowState(window)), afterPlan, handle)
}

async function runFocus(input: unknown, ctx: Ctx): Promise<NativeOsToolResult> {
  const early = aborted(ctx)
  if (early) return early
  const parsed = parseFocus(input)
  if (!parsed) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
  if (containsSecret(parsed)) return failed(ctx.dryRun, 'E_DENIED', TARGET_REFUSED)
  if ('undo_handle' in parsed) return withIdempotency('native.window.focus', parsed, ctx, true, () => undo(parsed.undo_handle, ctx))
  return withIdempotency('native.window.focus', parsed, ctx, true, () => performFocus(parsed, ctx))
}

function schema(parse: (input: unknown) => unknown, json: Record<string, unknown>): NativeOsTool['args'] {
  return {
    parse(input: unknown) {
      const value = parse(input)
      if (value === undefined) throw new Error(SCHEMA)
      return value
    },
    toJSONSchema() {
      return json
    },
  }
}

function defineTool(spec: {
  id: string
  description: string
  tier: Tier
  rungs: readonly Rung[]
  run: (input: unknown, ctx: Ctx) => Promise<NativeOsToolResult>
  parse: (input: unknown) => unknown
  json: Record<string, unknown>
}): NativeOsTool {
  if (!/^[a-z][a-z0-9]*(\.[a-z][a-z0-9_]*)+$/.test(spec.id)) throw new Error('capability id is not domain.verb')
  if (!(TIERS as readonly number[]).includes(spec.tier)) throw new Error('tier must be 0, 1, 2 or 3')
  if (spec.rungs.length === 0) throw new Error('rungs are missing')
  for (let i = 0; i < spec.rungs.length; i += 1) {
    const rung = spec.rungs[i]
    if (!rung || !(RUNGS as readonly string[]).includes(rung)) throw new Error('rungs must be T0–T5')
    if (i > 0) {
      const previous = RUNGS.indexOf(spec.rungs[i - 1] as Rung)
      const current = RUNGS.indexOf(rung)
      if (current <= previous) throw new Error('rungs are listed lowest first')
    }
  }
  if (spec.tier >= 1 && spec.rungs.includes('T5')) throw new Error('phase 1 does not use T5')
  return {
    id: spec.id,
    description: spec.description,
    tier: spec.tier,
    rungs: [...spec.rungs],
    dry_run: true,
    idempotency_key: spec.id,
    tier_escalation: [],
    args: schema(spec.parse, spec.json),
    run: spec.run,
  }
}

const objectSchema = { type: 'object', additionalProperties: false }

const launchQuit = defineTool({
  id: 'native.app.launch_quit',
  description: 'Launch an application or send SIGTERM. Force quit is native.app.kill. dry_run returns the plan and does not signal.',
  tier: 1,
  rungs: ['T0'],
  parse: parseLaunch,
  json: objectSchema,
  run: runLaunch,
})

const kill = defineTool({
  id: 'native.app.kill',
  description: 'Send SIGKILL. Tier 3. A live call requires confirmed true and does not run otherwise. SIGKILL cannot be undone.',
  tier: 3,
  rungs: ['T0'],
  parse: parseKill,
  json: objectSchema,
  run: runKill,
})

const tile = defineTool({
  id: 'native.window.tile',
  description: 'Move a window to a grid preset or an explicit frame. dry_run returns the rectangle and does not move the window.',
  tier: 1,
  rungs: ['T4'],
  parse: parseTile,
  json: objectSchema,
  run: runTile,
})

const focus = defineTool({
  id: 'native.window.focus',
  description: 'Focus, minimize, restore, maximize, or fullscreen a window, or minimize the other windows. dry_run returns the plan.',
  tier: 1,
  rungs: ['T0', 'T4'],
  parse: parseFocus,
  json: objectSchema,
  run: runFocus,
})

function spaceParse(kind: 'list' | 'create' | 'delete' | 'label' | 'switch' | 'move') {
  return (input: unknown): unknown => {
    if (!isRecord(input)) return undefined
    if (kind === 'list' || kind === 'create') return onlyKeys(input, []) && Object.keys(input).length === 0 ? {} : undefined
    if (kind === 'delete' || kind === 'switch') {
      if (!onlyKeys(input, ['desktop_id'])) return undefined
      const desktopId = parseDesktopId(input.desktop_id)
      return desktopId ? { desktop_id: desktopId } : undefined
    }
    if (kind === 'label') {
      if (!onlyKeys(input, ['desktop_id', 'label'])) return undefined
      const desktopId = parseDesktopId(input.desktop_id)
      const label = parseLabel(input.label)
      return desktopId && label ? { desktop_id: desktopId, label } : undefined
    }
    if (!onlyKeys(input, ['window_id', 'desktop_id'])) return undefined
    const windowId = isWindowId(input.window_id) ? input.window_id : undefined
    const desktopId = parseDesktopId(input.desktop_id)
    return windowId && desktopId ? { window_id: windowId, desktop_id: desktopId } : undefined
  }
}

function spaceTool(spec: {
  id: string
  description: string
  tier: Tier
  kind: 'list' | 'create' | 'delete' | 'label' | 'switch' | 'move'
}): NativeOsTool {
  const reason = spec.tier === 0 ? SPACE_READ : SPACE_CHANGE
  return defineTool({
    id: spec.id,
    description: spec.description,
    tier: spec.tier,
    rungs: ['T4'],
    parse: spaceParse(spec.kind),
    json: objectSchema,
    run: async (input, ctx) => {
      const early = aborted(ctx)
      if (early) return early
      const parsed = spaceParse(spec.kind)(input)
      if (parsed === undefined) return failed(ctx.dryRun, 'E_UNSUPPORTED', SCHEMA)
      if (containsSecret(parsed)) return failed(ctx.dryRun, 'E_DENIED', TARGET_REFUSED)
      return withIdempotency(spec.id, parsed, ctx, spec.tier >= 1, async () =>
        failed(ctx.dryRun, 'E_UNSUPPORTED', VIRTUAL_DESKTOP_LIMIT, null, reason),
      )
    },
  })
}

const spaceList = spaceTool({
  id: 'native.space.list',
  description: 'Enumerate virtual desktops. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 0,
  kind: 'list',
})

const spaceCreate = spaceTool({
  id: 'native.space.create',
  description: 'Create a virtual desktop. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 1,
  kind: 'create',
})

const spaceDelete = spaceTool({
  id: 'native.space.delete',
  description: 'Delete a virtual desktop. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 1,
  kind: 'delete',
})

const spaceLabel = spaceTool({
  id: 'native.space.label',
  description: 'Label a virtual desktop. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 1,
  kind: 'label',
})

const spaceSwitch = spaceTool({
  id: 'native.space.switch',
  description: 'Switch virtual desktops. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 1,
  kind: 'switch',
})

const spaceMove = spaceTool({
  id: 'native.space.move_window',
  description: 'Move a window across virtual desktops. macOS has no public Spaces API; this returns the documented limitation.',
  tier: 1,
  kind: 'move',
})

export const appTools: readonly NativeOsTool[] = [
  launchQuit,
  kill,
  tile,
  focus,
  spaceList,
  spaceCreate,
  spaceDelete,
  spaceLabel,
  spaceSwitch,
  spaceMove,
]

export function register(server: NativeOsServer): void {
  for (const tool of appTools) server.add(tool)
}
