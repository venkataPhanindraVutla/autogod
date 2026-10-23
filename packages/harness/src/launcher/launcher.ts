import { spawn, type ChildProcess } from 'node:child_process'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { CapabilitySchema, ToolResultSchema, type Capability, type Grant, type ToolResult } from '@omnis/capability-spec'
import { CAPABILITY_META_KEY, createLogger, type Logger } from '@omnis/shared'
import {
  childEnvNames,
  currentPlatform,
  envNameIsSet,
  HELPER_ENV_NAMES,
  helperBinary,
  processGroupOf,
  resolveRoot,
  type PlatformInfo,
} from '@omnis/shared/platform'
import { z } from 'zod'
import type { CredentialStore } from '../credentials/keychain.js'
import { LauncherError } from './errors.js'
import type { ToolServerConfig, ToolServerManifest } from './manifest.js'
import { McpChild, RequestCancelled, RequestTimedOut } from './mcp-child.js'
import { ensureRuntimeDir, watchdogArgs, type RuntimeDir } from './runtime-dir.js'

/** The slice of the T-009 retriever the launcher needs. */
export interface CapabilityIndex {
  index(entries: readonly { capability: Capability; description: string }[]): Promise<void>
}

export type ServerState = 'up' | 'down' | 'failed' | 'skipped' | 'disabled'

export interface ServerStatus {
  id: string
  state: ServerState
  /** Why a server is skipped, down or failed. Never contains child output. */
  reason?: string
  restarts: number
  capabilityIds: string[]
}

export interface CapabilityStatus {
  id: string
  server: string
  available: boolean
}

export interface LauncherOptions {
  manifest: ToolServerManifest
  /** Directory the manifest lives in; relative `cwd` values resolve against it. */
  manifestDir: string
  index: CapabilityIndex
  runtime?: RuntimeDir
  /** Environment the child env is derived from. Default: process.env. */
  env?: NodeJS.ProcessEnv
  /** Where a manifest `credentialEnv` entry is read from (the credential broker's store). Without it those variables stay unset. */
  credentials?: CredentialStore
  /** Never auto-restart a server more than this many times in 60 s. Default 5. */
  maxRestartsPerMinute?: number
  /** Delay before restart n is `min(maxMs, baseMs * 2^n)`. Defaults 500 ms and 30 s. */
  backoff?: { baseMs: number; maxMs: number }
  /** A server that stayed up this long starts its backoff over. Default 30 s. */
  stableAfterMs?: number
  requestTimeoutMs?: number
  /**
   * Ceiling for one tools/call. Tools keep their own, shorter limits (a shell timeout, a build's 10 min); this only
   * stops a server that never answers. Default 15 min. Startup and listing keep `requestTimeoutMs`.
   */
  callTimeoutMs?: number
  /** Heartbeat write period. Default: a third of the watchdog timeout, at most 1 s. */
  heartbeatEveryMs?: number
  /** The machine description. Default: this one. Tests inject another OS to check `platforms` and the leader rule. */
  platform?: PlatformInfo
  /** pgid handed to the watchdog. Default: this process's group (`/proc` on Linux, `ps` on macOS); skipped on Windows. */
  resolvePgid?: () => Promise<number>
  /** This process's pid. Default `process.pid`; injected so tests need not be group leaders. */
  processPid?: number
  now?: () => number
  log?: Logger
}

export interface Launcher {
  readonly runtime: RuntimeDir
  /** Arguments the watchdog was (or would be) started with. */
  readonly watchdogArgs: readonly string[]
  status(): ServerStatus[]
  capabilities(): CapabilityStatus[]
  /** Validated contracts (from `_meta`) with the MCP `inputSchema`, for every capability of a server that is up. */
  contracts(): Array<{ capability: Capability; inputSchema?: unknown }>
  isAvailable(capabilityId: string): boolean
  /** Id of the server that offers the capability, or undefined when none does. */
  serverOf(capabilityId: string): string | undefined
  /** Why the offering server is not up, in words fit for a tool result. Undefined while up or unknown. */
  unavailableReason(capabilityId: string): string | undefined
  callTool(
    capabilityId: string,
    args: unknown,
    options?: { dryRun?: boolean; idempotencyKey?: string; grant?: Grant; signal?: AbortSignal },
  ): Promise<ToolResult>
  stop(): Promise<void>
}

const ListSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().default(''),
      inputSchema: z.unknown().optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
})

interface Listed {
  capability: Capability
  description: string
  inputSchema?: unknown
}

interface ServerEntry {
  config: ToolServerConfig
  state: ServerState
  reason?: string
  child: McpChild | null
  startedAt: number
  listed: Listed[]
  restartTimes: number[]
  restarts: number
  consecutive: number
  timer: NodeJS.Timeout | null
}

/** Why a server is not started on this OS, or undefined when it is. */
function platformSkip(config: ToolServerConfig, platform: PlatformInfo): string | undefined {
  if (!config.platforms || config.platforms.includes(platform.os)) return undefined
  return `not available on ${platform.os} (runs on ${config.platforms.join(', ')})`
}

export function buildChildEnv(
  server: ToolServerConfig,
  runtime: RuntimeDir,
  base: NodeJS.ProcessEnv,
  platform: PlatformInfo = currentPlatform(),
  /** Values of the server's `credentialEnv`, already resolved. */
  credentialValues: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  // Allowlisted base environment (per OS): a tool server does not inherit omnisd's secrets by default.
  for (const name of [...childEnvNames(platform), ...server.requiredEnv, ...server.optionalEnv]) {
    const value = base[name]
    if (value !== undefined) env[name] = value
  }
  // The helper has two names (ADR-0010 §5). A server that asks for either gets both, so it works
  // whichever one it reads.
  const helper = helperBinary(base)
  if (helper !== undefined && [...server.requiredEnv, ...server.optionalEnv].some((name) => (HELPER_ENV_NAMES as readonly string[]).includes(name))) {
    for (const name of HELPER_ENV_NAMES) env[name] = helper
  }
  Object.assign(env, server.env)
  Object.assign(env, credentialValues)
  env.OMNIS_SERVER_ID = server.id
  env.OMNIS_RUNTIME_DIR = runtime.dir
  env.OMNIS_INPUT_LOCK_PATH = runtime.lockPath
  env.OMNIS_HEARTBEAT_PATH = runtime.heartbeatPath
  // The launcher owns this directory, so the child must police it too.
  env.OMNIS_ENFORCE_OWNER_ONLY_DIR = '1'
  env.OMNIS_GRANTED_ROOTS = JSON.stringify(server.grantedRoots.map((root) => resolveRoot(root, platform)))
  return env
}

export async function startLauncher(options: LauncherOptions): Promise<Launcher> {
  const log = options.log ?? createLogger()
  const now = options.now ?? Date.now
  const platform = options.platform ?? currentPlatform()
  const baseEnv = options.env ?? process.env
  const maxRestarts = options.maxRestartsPerMinute ?? 5
  const backoff = options.backoff ?? { baseMs: 500, maxMs: 30_000 }
  const stableAfterMs = options.stableAfterMs ?? 30_000
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000
  const callTimeoutMs = options.callTimeoutMs ?? 15 * 60_000
  const runtime = options.runtime ?? ensureRuntimeDir()
  const watchdogConfig = options.manifest.watchdog?.enabled ? options.manifest.watchdog : undefined
  const watchdogTimeoutMs = watchdogConfig?.timeoutMs
  // The shell host starts the one watchdog itself (same heartbeat and lock paths) and sets this for omnisd.
  const watchdogExternal = baseEnv.OMNIS_WATCHDOG_EXTERNAL === '1'
  let stopping = false
  let started = false

  const entries = new Map<string, ServerEntry>()
  for (const config of options.manifest.servers) {
    entries.set(config.id, {
      config,
      state: config.enabled ? 'down' : 'disabled',
      child: null,
      startedAt: 0,
      listed: [],
      restartTimes: [],
      restarts: 0,
      consecutive: 0,
      timer: null,
    })
  }

  /**
   * `credentialEnv` values, read fresh on every start and restart. A missing or unreadable credential
   * leaves its variable unset (the server then reports itself unconfigured); the value is never logged.
   */
  async function resolveCredentialEnv(config: ToolServerConfig): Promise<Record<string, string>> {
    const values: Record<string, string> = {}
    for (const [envName, credentialName] of Object.entries(config.credentialEnv)) {
      if (!options.credentials) continue
      try {
        const value = await options.credentials.get(credentialName)
        if (typeof value === 'string' && value !== '') values[envName] = value
      } catch {
        log.error('launcher.credential_unavailable', { server: config.id, credential: credentialName })
      }
    }
    return values
  }

  /** Spawn, handshake and list. Throws LauncherError without leaving a live child behind. */
  async function bringUp(entry: ServerEntry): Promise<Listed[]> {
    const { config } = entry
    const cwd = config.cwd ? path.resolve(options.manifestDir, config.cwd) : undefined
    const credentialValues = await resolveCredentialEnv(config)
    const child = new McpChild({
      command: config.command,
      args: config.args,
      cwd,
      env: buildChildEnv(config, runtime, baseEnv, platform, credentialValues),
      requestTimeoutMs,
      onExit: (info) => onChildExit(entry, child, info),
    })
    try {
      const handshake = (async () => {
        await child.request('initialize', {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'omnisd-launcher', version: '0.0.0' },
        })
        child.notify('notifications/initialized')
        return child.request('tools/list')
      })()
      const listing = await handshake
      const listed = parseListing(config.id, listing)
      entry.child = child
      entry.startedAt = now()
      return listed
    } catch (error) {
      child.kill()
      if (error instanceof LauncherError) throw error
      throw new LauncherError('E_SERVER_START', `tool server ${config.id} did not start: ${messageOf(error)}`)
    }
  }

  function parseListing(serverId: string, raw: unknown): Listed[] {
    const parsed = ListSchema.safeParse(raw)
    if (!parsed.success) {
      throw new LauncherError('E_BAD_CAPABILITY', `tool server ${serverId} returned a malformed tools/list`)
    }
    const listed: Listed[] = []
    const seen = new Set<string>()
    for (const tool of parsed.data.tools) {
      const meta = CapabilitySchema.safeParse(tool._meta?.[CAPABILITY_META_KEY])
      if (!meta.success || meta.data.id !== tool.name) {
        throw new LauncherError(
          'E_BAD_CAPABILITY',
          `tool server ${serverId} advertises ${tool.name} without a valid capability contract`,
        )
      }
      if (seen.has(tool.name)) {
        throw new LauncherError('E_DUPLICATE_CAPABILITY', `tool server ${serverId} lists ${tool.name} twice`)
      }
      seen.add(tool.name)
      listed.push({
        capability: meta.data,
        description: tool.description.trim() || tool.name,
        ...(tool.inputSchema !== undefined ? { inputSchema: tool.inputSchema } : {}),
      })
    }
    return listed
  }

  function onChildExit(
    entry: ServerEntry,
    child: McpChild,
    info: { code: number | null; signal: NodeJS.Signals | null },
  ): void {
    if (entry.child !== child) return // a start that never completed
    entry.child = null
    if (stopping || !started) return
    const uptime = now() - entry.startedAt
    if (uptime >= stableAfterMs) entry.consecutive = 0
    entry.state = 'down'
    entry.reason = `exited (${info.signal ?? info.code ?? 'unknown'})`
    log.error('launcher.server_down', { server: entry.config.id, code: info.code, signal: info.signal })
    scheduleRestart(entry)
  }

  function scheduleRestart(entry: ServerEntry): void {
    if (stopping) return
    const cutoff = now() - 60_000
    entry.restartTimes = entry.restartTimes.filter((at) => at > cutoff)
    if (entry.restartTimes.length >= maxRestarts) {
      entry.state = 'failed'
      entry.reason = `restart limit of ${maxRestarts} per minute reached`
      log.error('launcher.server_failed', { server: entry.config.id })
      return
    }
    const delay = Math.min(backoff.maxMs, backoff.baseMs * 2 ** entry.consecutive)
    entry.consecutive += 1
    entry.timer = setTimeout(() => void restart(entry), delay)
    entry.timer.unref()
  }

  async function restart(entry: ServerEntry): Promise<void> {
    entry.timer = null
    if (stopping) return
    entry.restartTimes.push(now())
    entry.restarts += 1
    log.info('launcher.server_restarting', { server: entry.config.id, attempt: entry.restarts })
    try {
      const listed = await bringUp(entry)
      if (stopping) {
        entry.child?.kill()
        return
      }
      const before = entry.listed.map((item) => item.capability.id).sort().join(',')
      const after = listed.map((item) => item.capability.id).sort().join(',')
      if (before !== after) {
        // The retriever indexed the first set; a changed set needs an operator, not a silent swap.
        entry.child?.kill()
        entry.child = null
        entry.state = 'failed'
        entry.reason = 'restarted with a different capability set'
        log.error('launcher.server_failed', { server: entry.config.id })
        return
      }
      entry.state = 'up'
      entry.reason = undefined
      log.info('launcher.server_restarted', { server: entry.config.id })
    } catch (error) {
      entry.state = 'down'
      entry.reason = messageOf(error)
      log.error('launcher.restart_failed', { server: entry.config.id })
      scheduleRestart(entry)
    }
  }

  async function shutdownChildren(): Promise<void> {
    for (const entry of entries.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = null
    }
    await Promise.all([...entries.values()].map((entry) => entry.child?.stop()))
  }

  // ---- process group -------------------------------------------------------
  // The watchdog SIGKILLs the whole group. If omnisd is not the leader, that group
  // is some parent's (a shell, an IDE), so refuse before anything is spawned.
  // Windows has no process groups: the shell runs omnisd in a Job Object, which the watchdog and the
  // shell kill as a unit, so there is no leader to check.
  let pgid: number = options.processPid ?? process.pid
  if (platform.os !== 'win32') {
    try {
      pgid = await (options.resolvePgid ?? (() => processGroupOf(process.pid, platform)))()
    } catch (error) {
      throw new LauncherError('E_SERVER_START', `process group could not be read: ${messageOf(error)}`)
    }
  }
  if (platform.os !== 'win32' && pgid !== (options.processPid ?? process.pid)) {
    throw new LauncherError(
      'E_SERVER_START',
      `omnisd must be started as a process group leader (pid ${options.processPid ?? process.pid}, group ${pgid}); start it with setsid or detached`,
    )
  }

  // ---- start ---------------------------------------------------------------
  const toStart: ServerEntry[] = []
  for (const entry of entries.values()) {
    if (!entry.config.enabled) continue
    const skip = platformSkip(entry.config, platform)
    if (skip !== undefined) {
      entry.state = 'skipped'
      entry.reason = skip
      log.info('launcher.server_skipped', { server: entry.config.id, reason: skip })
      continue
    }
    const missing = entry.config.requiredEnv.filter((name) => !envNameIsSet(name, baseEnv))
    if (missing.length > 0) {
      entry.state = 'skipped'
      entry.reason = `required environment not set: ${missing.join(', ')}`
      log.error('launcher.server_skipped', { server: entry.config.id, missing })
      continue
    }
    toStart.push(entry)
  }

  const results = await Promise.allSettled(toStart.map((entry) => bringUp(entry)))
  const failures: unknown[] = []
  results.forEach((result, i) => {
    const entry = toStart[i]!
    if (result.status === 'fulfilled') {
      entry.listed = result.value
      entry.state = 'up'
    } else {
      failures.push(result.reason)
    }
  })
  const abort = async (error: LauncherError): Promise<never> => {
    await shutdownChildren()
    throw error
  }
  if (failures.length > 0) {
    const [only] = failures
    return abort(
      failures.length === 1 && only instanceof LauncherError
        ? only
        : new LauncherError('E_SERVER_START', failures.map(messageOf).join('; ')),
    )
  }

  const owners = new Map<string, string>()
  for (const entry of toStart) {
    for (const item of entry.listed) {
      const other = owners.get(item.capability.id)
      if (other !== undefined) {
        return abort(
          new LauncherError(
            'E_DUPLICATE_CAPABILITY',
            `capability ${item.capability.id} is offered by both ${other} and ${entry.config.id}`,
          ),
        )
      }
      owners.set(item.capability.id, entry.config.id)
    }
  }

  try {
    await options.index.index(toStart.flatMap((entry) => entry.listed))
  } catch (error) {
    // Retriever and gateway messages are fixed text with no key or response body, so the cause is safe to show.
    const code = (error as { code?: unknown }).code
    const detail = typeof code === 'string' && error instanceof Error ? error.message.slice(0, 200) : ''
    const cause = typeof code === 'string' ? ` (${code}${detail ? `: ${detail}` : ''})` : ''
    return abort(new LauncherError('E_INDEX', `indexing capabilities failed${cause}`))
  }

  // ---- heartbeat and watchdog ---------------------------------------------
  const heartbeatEvery = options.heartbeatEveryMs ?? Math.min(1000, Math.floor((watchdogTimeoutMs ?? 3000) / 3))
  function beat(): void {
    // Rename, not in-place write: the watchdog treats an unparseable file as a hang.
    const tmp = `${runtime.heartbeatPath}.tmp`
    try {
      writeFileSync(tmp, String(now()), { mode: 0o600 })
      renameSync(tmp, runtime.heartbeatPath)
    } catch {
      log.error('launcher.heartbeat_failed')
    }
  }
  beat()
  const heartbeatTimer = setInterval(beat, heartbeatEvery)
  heartbeatTimer.unref()

  let watchdog: ChildProcess | null = null
  let args: string[] = []
  try {
    args = watchdogArgs({ pgid, runtime, timeoutMs: watchdogTimeoutMs })
    if (watchdogConfig && !watchdogExternal) {
      const spawned = spawn(watchdogConfig.command, [...watchdogConfig.args, ...args], {
        stdio: 'ignore',
        shell: false,
      })
      watchdog = spawned
      // The kill switch is not optional: a watchdog that cannot start fails the start.
      await new Promise<void>((resolve, reject) => {
        spawned.once('spawn', () => resolve())
        spawned.once('error', (error) =>
          reject(new Error(`could not spawn ${watchdogConfig.command}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`)),
        )
      })
      spawned.on('error', () => log.error('launcher.watchdog_failed'))
      spawned.unref()
    }
  } catch (error) {
    clearInterval(heartbeatTimer)
    watchdog?.kill('SIGTERM')
    rmSync(runtime.heartbeatPath, { force: true })
    return abort(new LauncherError('E_SERVER_START', `watchdog could not start: ${messageOf(error)}`))
  }

  started = true
  // A child that died between its handshake and now was ignored by onChildExit.
  for (const entry of toStart) {
    if (entry.child?.isExited) onChildExit(entry, entry.child, { code: null, signal: null })
  }
  log.info('launcher.started', {
    servers: toStart.map((entry) => entry.config.id),
    capabilities: owners.size,
  })

  function entryOf(capabilityId: string): ServerEntry | undefined {
    for (const entry of entries.values()) {
      if (entry.listed.some((item) => item.capability.id === capabilityId)) return entry
    }
    return undefined
  }

  return {
    runtime,
    watchdogArgs: args,
    status() {
      return [...entries.values()].map((entry) => ({
        id: entry.config.id,
        state: entry.state,
        ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        restarts: entry.restarts,
        capabilityIds: entry.listed.map((item) => item.capability.id),
      }))
    },
    capabilities() {
      return [...entries.values()].flatMap((entry) =>
        entry.listed.map((item) => ({
          id: item.capability.id,
          server: entry.config.id,
          available: entry.state === 'up',
        })),
      )
    },
    contracts() {
      return [...entries.values()]
        .filter((entry) => entry.state === 'up')
        .flatMap((entry) =>
          entry.listed.map((item) => ({
            capability: item.capability,
            ...(item.inputSchema !== undefined ? { inputSchema: item.inputSchema } : {}),
          })),
        )
    },
    isAvailable(capabilityId) {
      return entryOf(capabilityId)?.state === 'up'
    },
    serverOf(capabilityId) {
      return entryOf(capabilityId)?.config.id
    },
    unavailableReason(capabilityId) {
      const entry = entryOf(capabilityId)
      return entry && entry.state !== 'up' ? reasonOf(entry) : undefined
    },
    async callTool(capabilityId, callArgs, callOptions) {
      const entry = entryOf(capabilityId)
      const refuse = (explanation: string, code: 'E_UNSUPPORTED' | 'E_TIMEOUT' = 'E_UNSUPPORTED'): ToolResult =>
        ToolResultSchema.parse({
          ok: false,
          dry_run: callOptions?.dryRun === true,
          before: null,
          after: null,
          undo_handle: null,
          undo_unavailable_reason: code === 'E_TIMEOUT' ? 'the call was stopped before it confirmed a change' : 'the call was not sent',
          error: { code, explanation },
        })
      if (!entry) return refuse(`no tool server offers ${capabilityId}`)
      if (entry.state !== 'up' || !entry.child) {
        return refuse(reasonOf(entry))
      }
      try {
        const raw = (await entry.child.request('tools/call', {
          name: capabilityId,
          arguments: callArgs,
          ...(callOptions?.dryRun !== undefined ? { dry_run: callOptions.dryRun } : {}),
          ...(callOptions?.idempotencyKey !== undefined ? { idempotency_key: callOptions.idempotencyKey } : {}),
          ...(callOptions?.grant !== undefined ? { grant: callOptions.grant } : {}),
        }, { timeoutMs: callTimeoutMs, ...(callOptions?.signal ? { signal: callOptions.signal } : {}) })) as { structuredContent?: unknown }
        return ToolResultSchema.parse(raw.structuredContent)
      } catch (error) {
        if (error instanceof RequestCancelled) return refuse('the call was cancelled', 'E_TIMEOUT')
        if (error instanceof RequestTimedOut) return refuse(`tool server ${entry.config.id} did not answer in time`, 'E_TIMEOUT')
        return refuse(`tool server ${entry.config.id} did not return a valid result`)
      }
    },
    async stop() {
      if (stopping) return
      stopping = true
      clearInterval(heartbeatTimer)
      await shutdownChildren()
      watchdog?.kill('SIGTERM')
      // A missing heartbeat means "not running" to the watchdog; a stale one would halt a clean exit.
      rmSync(runtime.heartbeatPath, { force: true })
    },
  }
}

function reasonOf(entry: ServerEntry): string {
  return entry.state === 'failed'
    ? `tool server ${entry.config.id} has failed and is not restarting`
    : `tool server ${entry.config.id} is restarting`
}

function messageOf(error: unknown): string {
  if (error instanceof LauncherError) return error.message
  return error instanceof Error ? error.message : 'unknown error'
}
