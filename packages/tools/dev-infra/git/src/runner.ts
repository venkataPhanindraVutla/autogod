import type { ErrorCode } from '../../../../capability-spec/src/index.js'
import { createId, type Grant } from '../../../../shared/src/index.js'
import {
  assessCommand,
  computeCommand,
  contextOf,
  executeShell,
  shellCapability,
  shellGrantFrom,
  type ShellArgs,
} from '../../shell/src/index.js'
import type { EscalationTrigger, Tier } from '../../../../capability-spec/src/index.js'
import type { ResolveArgs } from './schema.js'

export interface CommandRequest {
  timeoutMs: number
  /** ADR-0011. The call's grant: the roots and the approval the shell checks the command against. */
  grant?: Grant | undefined
  signal?: AbortSignal | undefined
}

/**
 * The tier and triggers the shell will compute for a command this tool builds, so the tool's own tier
 * already counts them (a title with a `?` is a glob to the shell). Nothing here is approved.
 */
export function commandNeeds(command: string, cwd: string, grant: Grant | undefined): { tier: Tier; triggers: EscalationTrigger[] } {
  const args: ShellArgs = { command: withGitEnv(command), cwd, timeout_ms: 1, background: false, network: false }
  const decision = computeCommand(shellCapability, args, contextOf(shellGrantFrom(grant, cwd)))
  return { tier: decision.tier, triggers: decision.escalations }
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
 * The shell executor gives git a pty and cannot carry an env of its own, so
 * the env is set on the command itself. A pty makes git start a pager, which
 * blocks until the timeout, and a credential prompt would block the same way.
 * One helper, applied in the one place commands are run, so no call site can
 * miss it. assessCommand sees the same git argv with or without the prefix.
 */
export const GIT_ENV = 'GIT_PAGER=cat PAGER=cat GIT_TERMINAL_PROMPT=0'

export function withGitEnv(command: string): string {
  if (command.startsWith('git ')) return `${GIT_ENV} ${command}`
  if (command.startsWith('gh ')) return `${GH_ENV} ${command}`
  return command
}

/**
 * gh reads its own credential store. No token is ever set here: the prefix
 * only stops prompts, a pager and color codes from reaching a pty.
 */
export const GH_ENV = 'GH_PROMPT_DISABLED=1 GH_PAGER=cat NO_COLOR=1'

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
        command: withGitEnv(command),
        cwd,
        timeout_ms: request.timeoutMs,
        background: false,
        // git and gh run outside the dev-shell sandbox (ADR-0012 scope); the flag only matters there.
        network: false,
      }
      // The same grant the tool was called with, plus this working directory: the shell only runs
      // what the call's approval already covers.
      const grant = shellGrantFrom(request.grant, cwd)
      const decision = assessCommand(shellCapability, shellArgs, grant)
      if (decision.action === 'deny') {
        return { exitCode: 1, stdout: '', code: decision.error?.code ?? 'E_DENIED' }
      }
      const result = await exec(shellArgs, {
        dryRun: false,
        grant,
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
