import type { ErrorCode } from '../../../../capability-spec/src/index.js'
import { createId } from '../../../../shared/src/index.js'
import {
  assessCommand,
  executeShell,
  shellCapability,
  type ShellArgs,
} from '../../shell/src/index.js'
import type { PolicyArg, ResolveArgs } from './schema.js'

export interface CommandRequest {
  timeoutMs: number
  roots: readonly string[]
  policy?: PolicyArg
  signal?: AbortSignal
}

export interface CommandOutput {
  exitCode: number
  stdout: string
  /** Raw stderr. Only commit uses it, and only through summarizeFailure. */
  stderr?: string
  code?: ErrorCode
}

export interface CommandRunner {
  run(command: string, cwd: string, request: CommandRequest): Promise<CommandOutput>
}

/** Single quotes keep the shell parser from seeing metacharacters as syntax. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function testCommand(runner: ResolveArgs['test_runner'], script?: string): string {
  if (runner === 'node') return script === undefined ? 'node --test' : `node ${shQuote(script)}`
  if (script !== undefined) return `${runner} run ${shQuote(script)}`
  if (runner === 'pytest') return 'pytest'
  if (runner === 'cargo') return 'cargo test'
  if (runner === 'go') return 'go test ./...'
  return `${runner} test`
}

type Execute = typeof executeShell

/**
 * The only spawn path. stderr is returned raw so a failing git hook can be
 * explained, but gh and git write tokens there: no caller may put it in a
 * result or a log except through summarizeFailure. assessCommand is the shell's own gate, so a
 * `--force` token cannot run unless the same confirmation policy is passed.
 */
export function createShellRunner(exec: Execute = executeShell): CommandRunner {
  return {
    async run(command, cwd, request) {
      const shellArgs: ShellArgs = {
        command,
        cwd,
        timeout_ms: request.timeoutMs,
        roots: [...request.roots],
        org_domains: [],
        background: false,
        ...(request.policy ? { policy: request.policy } : {}),
      }
      const decision = assessCommand(shellCapability, shellArgs)
      if (decision.action === 'deny') {
        return { exitCode: 1, stdout: '', code: decision.error?.code ?? 'E_DENIED' }
      }
      const result = await exec(shellArgs, {
        dryRun: false,
        idempotencyKey: createId('gitcmd'),
        signal: request.signal,
      })
      if (!result.ok) {
        return { exitCode: 1, stdout: '', code: result.error?.code ?? 'E_DENIED' }
      }
      const after = result.after
      const raw =
        after && typeof after === 'object' && 'stdout' in after && typeof after.stdout === 'string' ? after.stdout : ''
      const stdout = raw.replaceAll('\r', '')
      const rawErr =
        after && typeof after === 'object' && 'stderr' in after && typeof after.stderr === 'string' ? after.stderr : ''
      const exitCode =
        after && typeof after === 'object' && 'exit_code' in after && typeof after.exit_code === 'number'
          ? after.exit_code
          : 1
      return { exitCode, stdout, stderr: rawErr.replaceAll('\r', '') }
    },
  }
}
