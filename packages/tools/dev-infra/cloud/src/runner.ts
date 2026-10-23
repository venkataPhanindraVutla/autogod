/**
 * Default execution goes through the T-120 shell executor's public export.
 * Tests inject a runner so the suite never calls a cloud API. `env -i`
 * applies the temp config dir because executeShell keeps process.env.
 */
import { createId } from '@omnis/shared'
import { executeShell, toolGrant, toolSandbox, type ShellArgs } from '../../shell/src/index.js'

export interface CliRequest {
  argv: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  signal?: AbortSignal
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
 * The tool gate already decided the tier. Naming the executor's triggers
 * here only lets a confirmed prod profile through that second check. A hard
 * deny with no escalation is not retried.
 */
export const shellRunner: CliRunner = async (request) => {
  const command = commandFor(request)
  if (!command) throw new CliUnavailable()
  const shellArgs: ShellArgs = {
    command,
    cwd: request.cwd,
    timeout_ms: 8_000,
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
    // The CLI calls its API, so it keeps the network; it writes only its temp config dir (HOME and cwd).
    sandbox: toolSandbox([request.cwd], true),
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
