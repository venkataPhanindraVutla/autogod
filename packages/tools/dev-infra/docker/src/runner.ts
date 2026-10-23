/**
 * Default execution goes through the T-120 shell executor's public export.
 * Tests inject a runner so the suite never starts a daemon. `env -i` is the
 * command prefix because executeShell keeps process.env, and that env can
 * hold DOCKER_HOST and cloud credentials.
 */
import { createId } from '@omnis/shared'
import { baseEnv, definedOnly } from '@omnis/shared/platform'
import { executeShell, toolGrant, toolSandbox, type ShellArgs } from '../../shell/src/index.js'

export interface CliRequest {
  argv: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  signal?: AbortSignal
  /** How long the command may run; 8 s unless the command needs longer (a build, a run that pulls its image). */
  timeoutMs?: number
}

export interface CliResponse {
  exitCode: number
  stdout: string
  stderr: string
}

export type CliRunner = (request: CliRequest) => Promise<CliResponse>

export class CliUnavailable extends Error {
  constructor() {
    super('runner unavailable')
    this.name = 'CliUnavailable'
  }
}

export class CliTimedOut extends Error {
  constructor() {
    super('runner timed out')
    this.name = 'CliTimedOut'
  }
}

export const unavailableRunner: CliRunner = async () => {
  throw new CliUnavailable()
}

export interface ToolCall {
  dryRun: boolean
  idempotencyKey?: string
  signal?: AbortSignal
  runner?: CliRunner
}

/** process.env is not copied: it carries credentials and DOCKER_HOST. */
export function scrubbedEnv(home: string): Record<string, string> {
  return definedOnly(baseEnv({ HOME: home }))
}

function shellQuote(token: string): string {
  return `'${token.replaceAll("'", `'\\''`)}'`
}

function commandFor(request: CliRequest): string | null {
  const assignments: string[] = []
  for (const [key, value] of Object.entries(request.env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) return null
    assignments.push(`${key}=${shellQuote(value)}`)
  }
  return ['env', '-i', ...assignments, ...request.argv.map(shellQuote)].join(' ')
}

/**
 * The tool gate already decided the tier. The executor has its own copy of
 * the same triggers, so a confirmed `docker system prune` would be refused
 * again unless those triggers are named on the shell call. A hard deny
 * (empty escalation list, such as rm -rf on a system path) is not retried.
 */
export const shellRunner: CliRunner = async (request) => {
  const command = commandFor(request)
  if (!command) throw new CliUnavailable()
  const shellArgs: ShellArgs = {
    command,
    cwd: request.cwd,
    timeout_ms: request.timeoutMs ?? 8_000,
    background: false,
    network: false,
  }
  // This tool's own gate already approved the command; the shell gets exactly what it computes. A hard deny gets none.
  const grant = toolGrant(shellArgs, [request.cwd], 'computed')
  if (!grant) return { exitCode: 1, stdout: '', stderr: '' }
  const result = await executeShell(shellArgs, {
    dryRun: false,
    idempotencyKey: createId('t124'),
    grant,
    // HOME is the working folder (scrubbedEnv), so the CLI's own state stays there; the daemon is reached over its socket.
    sandbox: toolSandbox([request.cwd]),
    signal: request.signal,
  })
  if (!result.ok) {
    if (result.error?.code === 'E_TIMEOUT') throw new CliTimedOut()
    if (result.error?.code === 'E_UNSUPPORTED') return { exitCode: 127, stdout: '', stderr: '' }
    return { exitCode: 1, stdout: '', stderr: '' }
  }
  const after = result.after
  if (!after || typeof after !== 'object') return { exitCode: 1, stdout: '', stderr: '' }
  const record = after as { stdout?: unknown; stderr?: unknown; exit_code?: unknown }
  const exitCode = typeof record.exit_code === 'number' ? record.exit_code : 1
  const stdout = typeof record.stdout === 'string' ? record.stdout : ''
  const stderr = typeof record.stderr === 'string' ? record.stderr : ''
  return { exitCode, stdout, stderr }
}
