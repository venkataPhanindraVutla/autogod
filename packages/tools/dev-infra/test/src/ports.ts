import {
  createLogger,
  defineCapability,
  defineTool,
  grantRootedArgs,
  redact,
  withGrantRoots,
  z,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
  type ToolResultBody,
} from './deps.js'
import { storeCached, takeCached } from './cache.js'
import { resolveCwd } from './confine.js'
import { callShell, shellExecutor, shellOutput, type ShellExecutor } from './executor.js'
import { lsofCommand, parseLsof, parsePs, PS_COMMAND, type LsofRow, type ProcRow } from './lsof.js'
import { procSourceFromEnv, WINDOWS_OWN_UID, type ProcSource } from './proc-helper.js'
import { errno, failed, settle, succeeded } from './result.js'
import { currentPlatform, type PlatformOs } from '../../../../shared/src/platform/index.js'

export const PortLookupArgsSchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  protocol: z.enum(['tcp', 'udp']),
  cwd: z.string().min(1),
  roots: z.array(z.string().min(1)).min(1),
  timeout_ms: z.number().int().positive().max(60_000),
})

export const PortKillArgsSchema = z.strictObject({
  port: z.number().int().min(1).max(65535),
  protocol: z.enum(['tcp', 'udp']),
  pid: z.number().int().positive(),
  cwd: z.string().min(1),
  roots: z.array(z.string().min(1)).min(1),
  timeout_ms: z.number().int().positive().max(60_000),
})

export type PortLookupArgs = z.infer<typeof PortLookupArgsSchema>
export type PortKillArgs = z.infer<typeof PortKillArgsSchema>

export const portLookupCapability = defineCapability({
  id: 'dev.port.lookup',
  tier: 0,
  rungs: ['T0'],
  args: PortLookupArgsSchema as never,
  dry_run: false,
  idempotency_key: 'dev.port.lookup',
  tier_escalation: [],
})

/**
 * KILL is tier 3 (ARCHITECTURE §7.1). Nothing in ESCALATION_TRIGGERS can
 * raise a tier that is already 3, so the list stays empty.
 */
export const portKillCapability = defineCapability({
  id: 'dev.port.kill',
  tier: 3,
  rungs: ['T0'],
  args: PortKillArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.port.kill',
  tier_escalation: [],
})

export interface PortHost {
  execute: ShellExecutor
  /** macOS reads `lsof` and `ps` through the shell; Linux and Windows read the native helper's `proc.*` methods. */
  os: PlatformOs
  proc?: ProcSource | undefined
  uid: number
  selfPid: number
  signal(pid: number, signal: NodeJS.Signals): void
}

/**
 * Ownership is the caller's uid, not a system-path prefix. Homebrew and
 * /usr/local interpreters live under prefixes the shell treats as system
 * paths, and they are normal dev servers. launchd and kernel_task are
 * refused by name even when a uid happens to match.
 */
const PROTECTED = new Set([
  'launchd',
  'kernel_task',
  'syslogd',
  'logd',
  'mds',
  'mds_stores',
  'WindowServer',
  'loginwindow',
  'distnoted',
  'notifyd',
  'cfprefsd',
  'UserEventAgent',
  'trustd',
  'securityd',
  'opendirectoryd',
  'coreaudiod',
  'bluetoothd',
  'airportd',
  'configd',
  'powerd',
  'kernelmanagerd',
  'sysmond',
  'runningboardd',
  'amfid',
  'watchdogd',
  // Linux. `comm` is cut at 15 characters, so the long systemd names appear in their short form.
  'systemd',
  'init',
  'sshd',
  'dbus-daemon',
  'dbus-broker',
  'systemd-journal',
  'systemd-logind',
  'systemd-udevd',
  'systemd-resolve',
  'systemd-timesyn',
  'systemd-oomd',
  'NetworkManager',
  'wpa_supplicant',
  'polkitd',
  'cron',
  'rsyslogd',
  'agetty',
  'login',
  'containerd',
  'dockerd',
  'Xorg',
  'Xwayland',
  'gdm',
  'gdm3',
  'gnome-shell',
  'pipewire',
  'wireplumber',
  'pulseaudio',
  'udisksd',
  'upowerd',
  'avahi-daemon',
  'cupsd',
  'snapd',
  'chronyd',
  'kthreadd',
])

/**
 * Windows system and shell processes (lower case, no `.exe`). A Windows process has no uid, so the
 * helper's ownership flag is the first check and this list is the second: a service the user can
 * technically open (svchost, lsass) is still never ended by a port kill.
 */
const WINDOWS_PROTECTED = new Set([
  'system',
  'system idle process',
  'registry',
  'memory compression',
  'secure system',
  'smss',
  'csrss',
  'wininit',
  'winlogon',
  'services',
  'lsass',
  'lsaiso',
  'lsm',
  'svchost',
  'dwm',
  'fontdrvhost',
  'sihost',
  'taskhostw',
  'explorer',
  'ctfmon',
  'spoolsv',
  'audiodg',
  'searchindexer',
  'msmpeng',
  'nissrv',
  'securityhealthservice',
  'wlanext',
  'dllhost',
  'conhost',
  'runtimebroker',
  'startmenuexperiencehost',
  'shellexperiencehost',
  'wudfhost',
  'vmms',
  'vmcompute',
  'com.docker.backend',
])

/** `Svchost.EXE` and `svchost` are the same image. */
export function windowsImageName(command: string): string {
  return command.toLowerCase().replace(/\.exe$/, '')
}

export function currentUid(): number {
  if (typeof process.getuid === 'function') return process.getuid()
  return currentPlatform().os === 'win32' ? WINDOWS_OWN_UID : -1
}

export function createPortHost(over: Partial<PortHost> = {}): PortHost {
  return {
    execute: shellExecutor,
    os: currentPlatform().os,
    proc: currentPlatform().os === 'darwin' ? undefined : procSourceFromEnv(process.env, currentPlatform().os),
    uid: currentUid(),
    selfPid: process.pid,
    signal(pid, signal) {
      if (!Number.isInteger(pid) || pid <= 1) {
        throw Object.assign(new Error('refused'), { code: 'EPERM' })
      }
      process.kill(pid, signal)
    },
    ...over,
  }
}

export function isOwned(proc: { pid: number; uid: number; command: string }, uid: number, selfPid: number, os: PlatformOs = 'darwin'): boolean {
  if (!Number.isInteger(proc.pid) || proc.pid <= 1 || proc.pid === selfPid) return false
  if (proc.uid !== uid) return false
  if (os === 'win32') return !WINDOWS_PROTECTED.has(windowsImageName(proc.command))
  if (PROTECTED.has(proc.command)) return false
  return true
}

function killSet(target: ProcRow, rows: readonly ProcRow[], uid: number, selfPid: number, os: PlatformOs): number[] | undefined {
  if (!isOwned(target, uid, selfPid, os)) return undefined
  const children = new Map<number, ProcRow[]>()
  for (const row of rows) {
    const list = children.get(row.ppid)
    if (list) list.push(row)
    else children.set(row.ppid, [row])
  }
  const ordered: number[] = []
  const seen = new Set<number>([target.pid])
  const walk = (pid: number): void => {
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue
      if (!isOwned(child, uid, selfPid, os)) continue
      seen.add(child.pid)
      walk(child.pid)
      ordered.push(child.pid)
    }
  }
  walk(target.pid)
  ordered.push(target.pid)
  return ordered
}

function safeAddress(value: string): string {
  const redacted = redact(value)
  return typeof redacted === 'string' && redacted === value ? value : '[redacted]'
}

const lookupCache = new Map<string, { fingerprint: string; result: ToolResult }>()
const killCache = new Map<string, { fingerprint: string; result: ToolResult }>()

type Read<T> = { ok: true; rows: T[] } | { ok: false; failure: ToolResultBody }

async function readListeners(
  host: PortHost,
  protocol: 'tcp' | 'udp',
  port: number,
  cwd: string,
  roots: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  logger: Logger,
): Promise<Read<LsofRow>> {
  if (host.os !== 'darwin') {
    if (!host.proc) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', `the native helper is not configured: set OMNIS_NATIVE_HELPER to read ports on ${host.os === 'win32' ? 'Windows' : 'Linux'}`) }
    const read = await host.proc.listeners(protocol, port, signal)
    return read.ok ? read : { ok: false, failure: failed(false, read.failure.code, read.failure.explanation) }
  }
  const ran = await callShell(host.execute, lsofCommand(protocol, port), cwd, [cwd, ...roots], timeoutMs, signal, logger)
  if (!ran.ok && ran.error) return { ok: false, failure: failed(false, ran.error.code, ran.error.explanation) }
  const output = shellOutput(ran)
  if (!output) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'lsof did not return a port table') }
  if (output.exitCode === 127) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'lsof is not available') }
  const rows = parseLsof(output.stdout)
  if (output.stdout.trim().length > 0 && rows.length === 0) {
    return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'lsof output is not field format') }
  }
  if (rows.length === 0 && output.exitCode !== 0 && output.exitCode !== 1) {
    return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'lsof did not return a port table') }
  }
  return { ok: true, rows }
}

async function readProcs(
  host: PortHost,
  cwd: string,
  roots: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  logger: Logger,
): Promise<Read<ProcRow>> {
  if (host.os !== 'darwin') {
    if (!host.proc) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', `the native helper is not configured: set OMNIS_NATIVE_HELPER to read processes on ${host.os === 'win32' ? 'Windows' : 'Linux'}`) }
    const read = await host.proc.processes(signal)
    return read.ok ? read : { ok: false, failure: failed(false, read.failure.code, read.failure.explanation) }
  }
  const ran = await callShell(host.execute, PS_COMMAND, cwd, [cwd, ...roots], timeoutMs, signal, logger)
  if (!ran.ok && ran.error) return { ok: false, failure: failed(false, ran.error.code, ran.error.explanation) }
  const output = shellOutput(ran)
  if (!output) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'the process table could not be read') }
  if (output.exitCode === 127) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'ps is not available') }
  const rows = parsePs(output.stdout)
  if (rows.length === 0) return { ok: false, failure: failed(false, 'E_UNSUPPORTED', 'the process table could not be read') }
  return { ok: true, rows }
}

function signalTree(pids: readonly number[], host: PortHost): { signaled: number[]; denied: boolean } {
  const signaled: number[] = []
  for (const pid of pids) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === host.selfPid) return { signaled, denied: true }
    try {
      host.signal(pid, 'SIGTERM')
      signaled.push(pid)
    } catch (error) {
      if (errno(error) === 'ESRCH') continue
      return { signaled, denied: true }
    }
  }
  return { signaled, denied: false }
}

/**
 * Windows has no signals: the helper's `proc.kill_tree` ends the whole tree under the port owner,
 * children first, and itself refuses the System process, its own parents and any tree that is not
 * this user's. `planned` is what the ownership check above allowed, and it is what is reported.
 */
async function killOnWindows(
  host: PortHost,
  pid: number,
  planned: readonly number[],
  before: unknown,
  signal: AbortSignal | undefined,
  done: (body: ToolResultBody, store: boolean, fields?: Record<string, unknown>) => ToolResult,
): Promise<ToolResult> {
  if (!host.proc?.killTree) {
    return done(failed(false, 'E_UNSUPPORTED', 'the native helper cannot end a process tree: set OMNIS_NATIVE_HELPER to the Windows helper', before), true)
  }
  const ended = await host.proc.killTree(pid, signal)
  if (!ended.ok) {
    // E_PARTIAL: some of the tree ended. The helper's survivors list says which, so the result says it too.
    const partial = ended.failure.code === 'E_PARTIAL' && ended.failure.after !== undefined ? { after: ended.failure.after, reason: 'a terminated process cannot be restored' } : undefined
    return done(failed(false, ended.failure.code, ended.failure.explanation, before, partial), true)
  }
  return done(
    succeeded(false, before, { signaled: [...planned], signal: 'TERM' }, 'a terminated process cannot be restored'),
    true,
    { signaled: planned.length },
  )
}

export async function lookupPort(input: unknown, ctx: ToolContext, host: PortHost, logger?: Logger): Promise<ToolResult> {
  // T-025: the roots are the harness grant's; the call itself never names them.
  const args = PortLookupArgsSchema.parse(withGrantRoots(input, ctx.grant))
  const log = logger ?? createLogger()
  const cached = takeCached(lookupCache, ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.kind === 'hit') return cached.result
  const deny = (body: ToolResultBody, store: boolean): ToolResult => {
    const parsed = settle(log, 'dev.port.lookup', body)
    storeCached(lookupCache, ctx.dryRun, ctx.idempotencyKey, args, parsed, store)
    return parsed
  }
  if (cached.kind === 'conflict') return deny(failed(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments'), false)

  const before = { port: args.port, protocol: args.protocol }
  const cwd = await resolveCwd(args.roots, args.cwd)
  if (cwd === 'not-directory') return deny(failed(ctx.dryRun, 'E_UNSUPPORTED', 'cwd is not a directory', before), true)
  if (cwd === 'outside') return deny(failed(ctx.dryRun, 'E_DENIED', 'the path is outside the granted roots', before), true)
  if (ctx.signal?.aborted) return deny(failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the port was inspected', before), false)

  const listeners = await readListeners(host, args.protocol, args.port, cwd, args.roots, args.timeout_ms, ctx.signal, log)
  if (!listeners.ok) return deny({ ...listeners.failure, dry_run: ctx.dryRun, before }, true)
  const after = {
    listeners: listeners.rows.map((row) => ({
      pid: row.pid,
      uid: row.uid,
      command: row.command,
      addresses: row.addresses.map(safeAddress),
      owned: isOwned(row, host.uid, host.selfPid, host.os),
    })),
  }
  const parsed = settle(
    log,
    'dev.port.lookup',
    succeeded(ctx.dryRun, before, after, 'a port lookup has nothing to undo'),
    { listeners: after.listeners.length },
  )
  storeCached(lookupCache, ctx.dryRun, ctx.idempotencyKey, args, parsed, true)
  return parsed
}

export async function killPort(input: unknown, ctx: ToolContext, host: PortHost, logger?: Logger): Promise<ToolResult> {
  const args = PortKillArgsSchema.parse(withGrantRoots(input, ctx.grant))
  const log = logger ?? createLogger()
  const cached = takeCached(killCache, ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.kind === 'hit') return cached.result
  const done = (body: ToolResultBody, store: boolean, fields?: Record<string, unknown>): ToolResult => {
    const parsed = settle(log, 'dev.port.kill', body, fields)
    storeCached(killCache, ctx.dryRun, ctx.idempotencyKey, args, parsed, store)
    return parsed
  }
  if (cached.kind === 'conflict') {
    return done(failed(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments'), false)
  }

  const cwd = await resolveCwd(args.roots, args.cwd)
  if (cwd === 'not-directory') return done(failed(ctx.dryRun, 'E_UNSUPPORTED', 'cwd is not a directory'), true)
  if (cwd === 'outside') return done(failed(ctx.dryRun, 'E_DENIED', 'the path is outside the granted roots'), true)
  if (ctx.signal?.aborted) return done(failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the port was inspected'), false)

  const listeners = await readListeners(host, args.protocol, args.port, cwd, args.roots, args.timeout_ms, ctx.signal, log)
  if (!listeners.ok) return done({ ...listeners.failure, dry_run: ctx.dryRun }, true)
  const listener = listeners.rows.find((row) => row.pid === args.pid)
  if (!listener) return done(failed(ctx.dryRun, 'E_DENIED', 'the pid does not own the port'), true)

  const table = await readProcs(host, cwd, args.roots, args.timeout_ms, ctx.signal, log)
  if (!table.ok) return done({ ...table.failure, dry_run: ctx.dryRun }, true)
  const row = table.rows.find((item) => item.pid === args.pid)
  if (!row || row.command !== listener.command || row.uid !== listener.uid) {
    return done(failed(ctx.dryRun, 'E_DENIED', 'the process is not owned'), true)
  }
  const planned = killSet(row, table.rows, host.uid, host.selfPid, host.os)
  if (!planned) return done(failed(ctx.dryRun, 'E_DENIED', 'the process is not owned'), true)

  const before = { port: args.port, protocol: args.protocol, pid: args.pid, command: listener.command }
  if (ctx.dryRun) {
    return done(succeeded(true, before, { planned, signal: 'SIGTERM' }, 'dry run applies nothing'), true, { planned: planned.length })
  }
  if (!ctx.idempotencyKey) {
    return done(failed(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call', before), false)
  }

  const again = await readListeners(host, args.protocol, args.port, cwd, args.roots, args.timeout_ms, ctx.signal, log)
  if (!again.ok) return done({ ...again.failure, dry_run: false, before }, true)
  const still = again.rows.find((item) => item.pid === listener.pid && item.uid === listener.uid && item.command === listener.command)
  if (!still) return done(failed(false, 'E_DENIED', 'the pid does not own the port', before), true)

  if (host.os === 'win32') return killOnWindows(host, args.pid, planned, before, ctx.signal, done)
  const { signaled, denied } = signalTree(planned, host)
  if (denied && signaled.length > 0) {
    return done(
      failed(false, 'E_PARTIAL', 'the process could not be signaled', before, {
        after: { signaled, signal: 'SIGTERM' },
        reason: 'a terminated process cannot be restored',
      }),
      true,
      { signaled: signaled.length },
    )
  }
  if (denied) return done(failed(false, 'E_DENIED', 'the process could not be signaled', before), true)
  return done(
    succeeded(false, before, { signaled, signal: 'SIGTERM' }, 'a terminated process cannot be restored'),
    true,
    { signaled: signaled.length },
  )
}

function lookupToolArgs() {
  return {
    parse(input: unknown): PortLookupArgs {
      return PortLookupArgsSchema.parse(input)
    },
    toJSONSchema(): Record<string, unknown> {
      return z.toJSONSchema(PortLookupArgsSchema) as Record<string, unknown>
    },
  }
}

function killToolArgs() {
  return {
    parse(input: unknown): PortKillArgs {
      return PortKillArgsSchema.parse(input)
    },
    toJSONSchema(): Record<string, unknown> {
      return z.toJSONSchema(PortKillArgsSchema) as Record<string, unknown>
    },
  }
}

export function createPortLookup(host: PortHost = createPortHost(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: portLookupCapability.id,
    description: 'List processes listening on a TCP or UDP port. Read-only.',
    tier: portLookupCapability.tier,
    rungs: portLookupCapability.rungs,
    dry_run: portLookupCapability.dry_run,
    idempotency_key: portLookupCapability.idempotency_key ?? 'dev.port.lookup',
    tier_escalation: portLookupCapability.tier_escalation,
    args: grantRootedArgs(lookupToolArgs()),
    async run(args, ctx) {
      return lookupPort(args, ctx, host, logger)
    },
  })
}

export function createPortKill(host: PortHost = createPortHost(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: portKillCapability.id,
    description: 'Send SIGTERM to a port owner and its same-uid descendants after an ownership check.',
    tier: portKillCapability.tier,
    rungs: portKillCapability.rungs,
    dry_run: portKillCapability.dry_run,
    idempotency_key: portKillCapability.idempotency_key ?? 'dev.port.kill',
    tier_escalation: portKillCapability.tier_escalation,
    args: grantRootedArgs(killToolArgs()),
    async run(args, ctx) {
      return killPort(args, ctx, host, logger)
    },
  })
}

export const portLookup = createPortLookup()
export const portKill = createPortKill()
