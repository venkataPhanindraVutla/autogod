import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import type { Readable } from 'node:stream'
import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import { createLogger, defineTool, deniedForGrant, grantShortfall, reportTier, type Grant, type Logger } from '@omnis/shared'
import { currentPlatform, helperBinary, killTree, type PlatformInfo, type PlatformOs } from '@omnis/shared/platform'
import { ShellArgsSchema, shellCapability, type ShellArgs } from './capability.js'
import { computeCommand, contextOf } from './decide.js'
import { SANDBOX_EXEC, sandboxProfile, sandboxReport, type SandboxPlan, type SandboxReport } from './sandbox.js'
import { findGitBash, GIT_BASH_HINT, parsePtyPidLine, plainTerminalText, windowsShellArgv, WINDOWS_HELPER_HINT } from './windows.js'

const PYTHON = '/usr/bin/python3'
const ZSH = '/bin/zsh'

/**
 * node-pty is not a dependency. The PTY comes from the Omnis helper's `--pty` mode (Pty.swift,
 * launched as a thin native binary, so it does not inherit Node's architecture); the same
 * contract is kept by this python bridge, which remains only as a fallback. Python's stdlib pty allocates the
 * master; stdout stays on that pty and stderr stays on a pipe so the two
 * streams can be captured separately. zsh -f skips the user rc files.
 * setsid makes the shell its own session, so a timeout has to signal that
 * process group as well as python's.
 */
const PTY_BRIDGE = `
import os, pty, select, sys
cmd = sys.argv[1]
master, slave = pty.openpty()
pid = os.fork()
if pid == 0:
    os.setsid()
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.close(master)
    try:
        os.close(3)
    except OSError:
        pass
    if slave > 2:
        os.close(slave)
    os.execv(${JSON.stringify(ZSH)}, ["zsh", "-f", "-c", cmd])
os.write(3, str(pid).encode() + b"\\n")
# The parent keeps its slave fd open until the shell has exited and the master
# is drained. macOS discards output still queued in the pty when the last
# slave fd closes, and the master then reads EOF, so closing early loses the
# tail of a fast command's output (observed: printf returning "").
# Holding it also means a backgrounded child that inherits the slave cannot
# keep this bridge alive after the shell is gone.
status = None
def pump(wait):
    while True:
        ready, _, _ = select.select([master], [], [], wait)
        if not ready:
            return
        try:
            data = os.read(master, 65536)
        except OSError:
            return
        if not data:
            return
        os.write(1, data)
while status is None:
    pump(0.02)
    done, st = os.waitpid(pid, os.WNOHANG)
    if done:
        status = st
pump(0)
if os.WIFSIGNALED(status):
    sys.exit(128 + os.WTERMSIG(status))
sys.exit(os.WEXITSTATUS(status))
`

/**
 * `exit` can fire before the stdout/stderr pipes have delivered their last
 * chunks, so resolving on it alone can drop or truncate output. After exit we
 * wait for both streams to end, but only this long: a backgrounded child
 * (`sleep 30 &`) inherits the bridge's stderr pipe and can hold it open
 * indefinitely, and a call must not hang on that. When the grace elapses we
 * resolve with what was captured and destroy the streams.
 */
const DRAIN_GRACE_MS = 250

const NO_UNDO = 'a shell command has no general undo'
const REJECTED = 'the call was rejected before it ran'

export interface ShellStreamEvent {
  stream: 'stdout' | 'stderr'
  chunk: string
}

export interface ShellCall {
  dryRun: boolean
  /** ADR-0011. Roots, org domains and the approved tier come from here, never from the arguments. */
  grant?: Grant | undefined
  idempotencyKey?: string
  signal?: AbortSignal
  onStream?: (event: ShellStreamEvent) => void
  logger?: Logger
  /** Test seam: the PTY helper binary. Defaults to OMNIS_NATIVE_HELPER (alias OMNIS_MACOS_HELPER). */
  helper?: string
  /** Test seam: the python fallback. Defaults to /usr/bin/python3. */
  python?: string
  /** Test seam: the OS to behave as. Defaults to the running one. */
  os?: PlatformOs
  /** Test seam: the shell binary. Defaults to /bin/zsh on macOS, bash on Linux and Git Bash on Windows. */
  shell?: string
  /** Test seam: where Windows looks for Git Bash (env, PATH). Defaults to the running machine. */
  platform?: PlatformInfo
  /** Test seam: file existence for the Git Bash search. */
  exists?: (file: string) => boolean
  /**
   * ADR-0012. On macOS the command runs under Seatbelt with this plan (`toolSandbox` for the fixed-command
   * callers); absent runs it unconfined, which only the git and env tools do, because a clone, a push or a
   * package install needs the network and writes outside the roots. Other systems report no sandbox.
   */
  sandbox?: SandboxPlan
  /** Test seam: the sandbox-exec binary. */
  sandboxExec?: string
}

/**
 * The shell and its flags per OS. macOS runs `zsh -f` (no rc files). Linux runs bash with no
 * profile and no rc, so the parsed bash policy is what executes (ADR-0010 §6). Windows runs Git for
 * Windows' bash.exe the same way; it is null when Git Bash is not installed.
 */
function shellFor(os: PlatformOs, override: string | undefined, call: ShellCall): { path: string; argv(command: string): string[] } | null {
  if (os === 'win32') {
    const found = override ?? findGitBash(call.platform ?? currentPlatform(), call.exists)
    return found ? { path: found, argv: windowsShellArgv } : null
  }
  if (os === 'darwin') return { path: override ?? ZSH, argv: (command) => ['-f', '-c', command] }
  if (os === 'linux') {
    const found = override ?? ['/bin/bash', '/usr/bin/bash'].find((candidate) => existsSync(candidate)) ?? '/bin/bash'
    // Linux ends a session leader's background jobs with SIGHUP when it exits, which macOS does not
    // (the drain-grace contract keeps a backgrounded child alive). Ignoring SIGHUP is inherited by
    // those jobs, as `nohup` does, without redirecting their output. `eval` runs the parsed command as is.
    return { path: found, argv: (command) => ['--noprofile', '--norc', '-c', 'trap "" HUP; eval "$1"', 'bash', command] }
  }
  return null
}

interface Cached {
  argsJson: string
  result: ToolResult
}

const cache = new Map<string, Cached>()
const jobs = new Set<Promise<void>>()

function track(job: Promise<void>): void {
  jobs.add(job)
  job.then(
    () => {
      jobs.delete(job)
    },
    () => {
      jobs.delete(job)
    },
  )
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function killGroup(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  void killTree(pid)
}

function rejected(explanation: string, dryRun: boolean, before: unknown, code: 'E_DENIED' | 'E_UNSUPPORTED' | 'E_TIMEOUT' = 'E_DENIED'): ToolResult {
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: REJECTED,
    error: { code, explanation },
  }
}

function readLine(stream: Readable): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const finish = (error?: Error): void => {
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      if (error) reject(error)
      else reject(new Error('pty pid closed'))
    }
    const onData = (chunk: Buffer | string): void => {
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl < 0) return
      stream.off('data', onData)
      stream.off('end', onEnd)
      stream.off('error', onError)
      resolve(buf.slice(0, nl))
    }
    const onEnd = (): void => finish()
    const onError = (): void => finish(new Error('pty pid failed'))
    stream.on('data', onData)
    stream.on('end', onEnd)
    stream.on('error', onError)
  })
}

export async function executeShell(args: ShellArgs, call: ShellCall): Promise<ToolResult> {
  const logger = call.logger ?? createLogger()
  const before = { cwd: args.cwd }
  // What the command needs, whatever was approved. The grant is compared to it below.
  const decision = computeCommand(shellCapability, args, contextOf(call.grant))
  const os = call.os ?? currentPlatform().os
  let report: SandboxReport | null = null
  try {
    report = call.sandbox && os === 'darwin' ? sandboxReport(call.sandbox) : null
  } catch {
    return rejected('a writable folder cannot be expressed in the sandbox profile', call.dryRun, before, 'E_UNSUPPORTED')
  }
  const sandboxed = <T extends object>(after: T): T | (T & { sandbox: SandboxReport }) => (report ? { ...after, sandbox: report } : after)

  const finish = (result: ToolResult, store: boolean): ToolResult => {
    const parsed = ToolResultSchema.parse(result)
    logger.info('shell.decision', {
      code: parsed.error?.code ?? 'ok',
      tier: decision.tier,
      escalations: decision.escalations,
    })
    // ADR-0011: only a success is replayed. A denial or a timeout must be able to run again under a later grant.
    if (store && parsed.ok && call.idempotencyKey) {
      cache.set(`${call.dryRun ? 'dry' : 'live'}:${call.idempotencyKey}`, {
        argsJson: canonical(args),
        result: parsed,
      })
    }
    return parsed
  }

  if (call.idempotencyKey) {
    const cached = cache.get(`${call.dryRun ? 'dry' : 'live'}:${call.idempotencyKey}`)
    if (cached) {
      if (cached.argsJson !== canonical(args)) {
        return finish(
          rejected('idempotency key was already used with different arguments', call.dryRun, before),
          false,
        )
      }
      return cached.result
    }
  }

  if (decision.action === 'deny' && decision.error) {
    return finish(
      {
        ok: false,
        dry_run: call.dryRun,
        before,
        after: null,
        undo_handle: null,
        undo_unavailable_reason: REJECTED,
        error: decision.error,
      },
      true,
    )
  }

  if (call.dryRun) {
    return finish(
      reportTier(
        {
          ok: true,
          dry_run: true,
          before,
          after: sandboxed({ tier: decision.tier, escalations: decision.escalations }),
          undo_handle: null,
          undo_unavailable_reason: 'dry run applies nothing',
        },
        { tier: decision.tier, triggers: decision.escalations },
      ),
      true,
    )
  }

  // ADR-0011 tool rule: the grant must cover the tier and triggers this command computes, and a tier 3
  // needs a click or a key press. A shortfall is not stored, so a later, higher grant can run it.
  const shortfall = grantShortfall(call.grant, { tier: decision.tier, triggers: decision.escalations })
  if (shortfall) return finish(deniedForGrant(shortfall, false, before), false)

  if (!call.idempotencyKey) {
    return finish(rejected('a mutation requires an idempotency key on the call', false, before, 'E_UNSUPPORTED'), false)
  }

  if (call.signal?.aborted) {
    return finish(rejected('the call was aborted', false, before), true)
  }

  const shell = shellFor(os, call.shell, call)
  if (!shell) {
    return finish(rejected(os === 'win32' ? GIT_BASH_HINT : 'the dev shell is not available on this system', false, before, 'E_UNSUPPORTED'), true)
  }
  if (!existsSync(shell.path)) {
    return finish(rejected(`${shell.path} is not available`, false, before, 'E_UNSUPPORTED'), true)
  }
  // The Omnis helper provides the PTY. Only macOS has a python fallback for when it is not configured.
  const helperPath = call.helper ?? helperBinary()
  const pythonPath = call.python ?? PYTHON
  const useHelper = Boolean(helperPath) && existsSync(helperPath as string)
  if (!useHelper && (os !== 'darwin' || !existsSync(pythonPath))) {
    return finish(
      rejected(
        os === 'win32'
          ? helperPath
            ? `the PTY helper ${helperPath} does not exist: reinstall Omnis`
            : WINDOWS_HELPER_HINT
          : os === 'linux'
          ? helperPath
            ? `the PTY helper ${helperPath} does not exist: reinstall Omnis`
            : 'no PTY bridge is available: set OMNIS_NATIVE_HELPER to the Omnis native helper binary'
          : helperPath
            ? `the PTY helper ${helperPath} does not exist and /usr/bin/python3 is not available; reinstall Omnis or install the Xcode Command Line Tools (xcode-select --install)`
            : 'no PTY bridge is available: set OMNIS_NATIVE_HELPER (or the alias OMNIS_MACOS_HELPER) to the Omnis native helper binary, or install the Xcode Command Line Tools (xcode-select --install) for /usr/bin/python3',
        false,
        before,
        'E_UNSUPPORTED',
      ),
      true,
    )
  }
  let directory = false
  try {
    directory = statSync(args.cwd).isDirectory()
  } catch {
    directory = false
  }
  if (!directory) {
    return finish(rejected('cwd is not a directory', false, before, 'E_UNSUPPORTED'), true)
  }

  const sandboxExec = call.sandboxExec ?? SANDBOX_EXEC
  // Fail closed: a sandboxed call never falls back to running unconfined.
  if (report && !existsSync(sandboxExec)) {
    return finish(rejected(`${sandboxExec} is not available, so the command cannot run sandboxed`, false, before, 'E_UNSUPPORTED'), true)
  }

  const windows = os === 'win32'
  const [ptyBridge, ptyArgs] = useHelper
    ? [helperPath as string, ['--pty', '--', shell.path, ...shell.argv(args.command)]]
    : [pythonPath, ['-c', PTY_BRIDGE, args.command]]
  // sandbox-exec execs the bridge, so fd 3 (the pid report) and the process group carry through unchanged.
  const [bridge, bridgeArgs] = report && call.sandbox
    ? [sandboxExec, ['-p', sandboxProfile(call.sandbox), ptyBridge, ...ptyArgs]]
    : [ptyBridge, ptyArgs]
  const child = spawn(bridge, bridgeArgs, {
    cwd: args.cwd,
    // Windows has no process groups and no fd 3: the helper prints the shell pid on stdout and the tree is ended with taskkill.
    detached: !windows,
    windowsHide: true,
    stdio: windows ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe', 'pipe'],
    env: process.env,
  })
  const pythonPid = child.pid ?? 0
  let shellPid = 0
  let timedOut = false
  let aborted = false
  let stdout = ''
  let stderr = ''

  const stop = (): void => {
    killGroup(shellPid)
    killGroup(pythonPid)
  }
  const timer = setTimeout(() => {
    timedOut = true
    stop()
  }, args.timeout_ms)
  const onAbort = (): void => {
    aborted = true
    stop()
  }
  call.signal?.addEventListener('abort', onAbort, { once: true })

  // On Windows the first stdout line is the pid report, not output.
  let pidLineSeen = !windows
  let prelude = ''
  let deliverPid: (line: string) => void = () => undefined
  let failPid: () => void = () => undefined
  const windowsPid = new Promise<string>((resolve, reject) => {
    deliverPid = resolve
    failPid = () => reject(new Error('pty pid closed'))
  })
  windowsPid.catch(() => undefined)
  child.stdout?.on('data', (chunk: Buffer) => {
    let text = chunk.toString('utf8')
    if (!pidLineSeen) {
      prelude += text
      const newline = prelude.indexOf('\n')
      if (newline < 0) return
      pidLineSeen = true
      text = prelude.slice(newline + 1)
      deliverPid(prelude.slice(0, newline))
      prelude = ''
      if (text === '') return
    }
    if (windows) text = plainTerminalText(text)
    stdout += text
    call.onStream?.({ stream: 'stdout', chunk: text })
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    stderr += text
    call.onStream?.({ stream: 'stderr', chunk: text })
  })

  // Listeners attach at spawn so a stream that ends before `exit` is not missed.
  const drained = (stream: Readable | null): Promise<void> =>
    new Promise((resolve) => {
      if (!stream || stream.destroyed) {
        resolve()
        return
      }
      stream.once('end', resolve)
      stream.once('close', resolve)
      stream.once('error', () => resolve())
    })
  const outputDrained = Promise.all([drained(child.stdout), drained(child.stderr)])

  const pidStream = child.stdio[3]
  const reap = new Promise<ToolResult>((resolve) => {
    const settle = (code: number | null): void => {
      if (timedOut) {
        resolve({
          ok: false,
          dry_run: false,
          before,
          after: sandboxed({ stdout, stderr, exit_code: null }),
          undo_handle: null,
          undo_unavailable_reason: NO_UNDO,
          error: { code: 'E_TIMEOUT', explanation: 'the deadline elapsed before the process group exited' },
        })
        return
      }
      if (aborted) {
        resolve(rejected('the call was aborted', false, before))
        return
      }
      resolve({
        ok: true,
        dry_run: false,
        before,
        after: sandboxed({ stdout, stderr, exit_code: code ?? 0 }),
        undo_handle: null,
        undo_unavailable_reason: NO_UNDO,
      })
    }
    child.on('error', () => {
      failPid()
      clearTimeout(timer)
      call.signal?.removeEventListener('abort', onAbort)
      resolve(rejected('the PTY bridge could not be started', false, before, 'E_UNSUPPORTED'))
    })
    child.on('exit', (code) => {
      failPid()
      clearTimeout(timer)
      call.signal?.removeEventListener('abort', onAbort)
      let graceTimer: NodeJS.Timeout | undefined
      const grace = new Promise<void>((done) => {
        graceTimer = setTimeout(done, DRAIN_GRACE_MS)
      })
      void Promise.race([outputDrained, grace]).then(() => {
        clearTimeout(graceTimer)
        child.stdout?.destroy()
        child.stderr?.destroy()
        settle(code)
      })
    })
  })

  let pidText = ''
  try {
    if (windows) {
      pidText = String(parsePtyPidLine(await windowsPid) ?? '')
    } else {
      if (!pidStream || typeof (pidStream as Readable).on !== 'function') {
        stop()
        return finish(rejected('the PTY bridge could not be started', false, before, 'E_UNSUPPORTED'), true)
      }
      pidText = await readLine(pidStream as Readable)
    }
  } catch {
    stop()
    const result = await reap
    return finish(result, true)
  }
  shellPid = Number(pidText)
  if (!Number.isInteger(shellPid) || shellPid <= 0) {
    stop()
    const result = await reap
    return finish(result, true)
  }
  if (timedOut || aborted) {
    stop()
    return finish(await reap, true)
  }

  if (args.background) {
    track(
      reap.then(() => undefined).catch(() => undefined),
    )
    return finish(
      {
        ok: true,
        dry_run: false,
        before,
        after: sandboxed({ background: true }),
        undo_handle: `pgid:${shellPid}`,
      },
      true,
    )
  }

  return finish(await reap, true)
}

const toolArgs = {
  parse(input: unknown): ShellArgs {
    return ShellArgsSchema.parse(input)
  },
  toJSONSchema(): Record<string, unknown> {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['command', 'cwd', 'timeout_ms'],
      properties: {
        command: { type: 'string', minLength: 1 },
        cwd: { type: 'string', minLength: 1 },
        timeout_ms: { type: 'integer', exclusiveMinimum: 0 },
        background: { type: 'boolean' },
        network: { type: 'boolean' },
      },
    }
  },
}

export const shellTool = defineTool({
  id: shellCapability.id,
  description: 'Run a shell command in a PTY process group after the command policy parses it.',
  tier: shellCapability.tier,
  rungs: shellCapability.rungs,
  dry_run: shellCapability.dry_run,
  idempotency_key: shellCapability.idempotency_key ?? 'dev.shell.run',
  tier_escalation: shellCapability.tier_escalation,
  args: toolArgs,
  async run(args, ctx) {
    const parsed = args as ShellArgs
    const grant = ctx.grant
    // A confirmed outside-root command was approved for where it writes, so only then are writes unconfined.
    const outside = grant?.triggers.includes('path_outside_root') === true
    return executeShell(parsed, {
      dryRun: ctx.dryRun,
      idempotencyKey: ctx.idempotencyKey,
      grant,
      signal: ctx.signal,
      // Roots come from the grant (ADR-0011), never from the plan; the working directory is where it runs.
      sandbox: { network: parsed.network === true, writable: outside ? null : [...(grant?.roots ?? []), parsed.cwd] },
    })
  },
})
