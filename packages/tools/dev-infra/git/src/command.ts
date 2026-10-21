import type { ToolResultBody } from '../../../../shared/src/index.js'
import type { CommandOutput } from './runner.js'
import {
  ABORTED,
  GH_MISSING,
  GIT_MISSING,
  GIT_REJECTED,
  REFUSED,
  TIMED_OUT,
  failed,
  type PublicBefore,
} from './result.js'

export function mapOutput(
  output: CommandOutput,
  which: 'git' | 'gh',
  before: PublicBefore,
): ToolResultBody | null {
  if (output.code === 'E_TIMEOUT') return failed(false, 'E_TIMEOUT', TIMED_OUT, before)
  if (output.exitCode === 127 || output.code === 'E_UNSUPPORTED') {
    return failed(false, 'E_UNSUPPORTED', which === 'gh' ? GH_MISSING : GIT_MISSING, before)
  }
  if (output.code === 'E_DENIED') return failed(false, 'E_DENIED', REFUSED, before)
  if (output.exitCode !== 0) return failed(false, 'E_DENIED', GIT_REJECTED, before)
  return null
}

export function ifAborted(signal: AbortSignal | undefined, dryRun: boolean): ToolResultBody | null {
  if (signal?.aborted) return failed(dryRun, 'E_DENIED', ABORTED, null)
  return null
}
