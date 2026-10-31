import { redact, type ToolResultBody } from '../../../../shared/src/index.js'
import type { CommandOutput, CommandRequest, CommandRunner } from './runner.js'
import { textIsSecret } from './scan.js'
import {
  ABORTED,
  COMMIT_REJECTED,
  GH_MISSING,
  GIT_MISSING,
  GIT_REJECTED,
  NO_IDENTITY,
  REFUSED,
  TIMED_OUT,
  failed,
  type PublicBefore,
} from './result.js'

export function mapOutput(
  output: CommandOutput,
  which: 'git' | 'gh',
  before: PublicBefore,
  /** A check that runs during a dry run must say so, or the server refuses the result and drops the tier. */
  dryRun = false,
): ToolResultBody | null {
  if (output.code === 'E_TIMEOUT') return failed(dryRun, 'E_TIMEOUT', TIMED_OUT, before)
  if (output.exitCode === 127 || output.code === 'E_UNSUPPORTED') {
    return failed(dryRun, 'E_UNSUPPORTED', which === 'gh' ? GH_MISSING : GIT_MISSING, before)
  }
  if (output.code === 'E_DENIED') return failed(dryRun, 'E_DENIED', REFUSED, before)
  if (output.exitCode !== 0) return failed(dryRun, 'E_DENIED', GIT_REJECTED, before)
  return null
}

export function ifAborted(signal: AbortSignal | undefined, dryRun: boolean): ToolResultBody | null {
  if (signal?.aborted) return failed(dryRun, 'E_DENIED', ABORTED, null)
  return null
}

const SUMMARY_LINES = 6
const SUMMARY_CHARS = 400
const CONTROL = /\u001b\[[0-9;]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f]/g

/**
 * A hook can print anything, including the secret it just found. Keep a few
 * lines, redact each line and drop any the scanner still flags, and cap the length.
 */
export function summarizeFailure(output: CommandOutput): string {
  const lines = `${output.stderr ?? ''}\n${output.stdout}`
    .replace(CONTROL, '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, SUMMARY_LINES)
    .map((line) => {
      const clean = redact(line)
      const text = typeof clean === 'string' ? clean : ''
      return textIsSecret(text) ? '[redacted]' : text
    })
  const joined = lines.join(' | ')
  return joined.length > SUMMARY_CHARS ? `${joined.slice(0, SUMMARY_CHARS)}...` : joined
}

/** Like mapOutput, but a plain non-zero exit from git commit carries the hook's own words. */
export function mapCommitOutput(output: CommandOutput, before: PublicBefore): ToolResultBody | null {
  const mapped = mapOutput(output, 'git', before)
  if (!mapped || mapped.error?.explanation !== GIT_REJECTED) return mapped
  const summary = summarizeFailure(output)
  return failed(false, 'E_DENIED', summary.length > 0 ? `${COMMIT_REJECTED}: ${summary}` : COMMIT_REJECTED, before)
}

/**
 * Commits belong to the user, so the identity must already be configured.
 * Returns a refusal when either value is missing; never supplies one.
 */
export async function requireIdentity(
  runner: CommandRunner,
  repo: string,
  request: CommandRequest,
  before: PublicBefore,
): Promise<ToolResultBody | null> {
  for (const key of ['user.name', 'user.email']) {
    const output = await runner.run(`git config ${key}`, repo, request)
    // git config exits 1 when the key is unset; that is the answer, not a failure.
    if (output.exitCode === 1 && output.code === undefined) return failed(false, 'E_DENIED', NO_IDENTITY, before)
    const failure = mapOutput(output, 'git', before)
    if (failure) return failure
    if (output.stdout.trim().length === 0) return failed(false, 'E_DENIED', NO_IDENTITY, before)
  }
  return null
}
