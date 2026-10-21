import { createId, executeShell, type Logger, type ShellArgs, type ShellCall, type ToolResult } from './deps.js'

export type ShellExecutor = (args: ShellArgs, call: ShellCall) => Promise<ToolResult>

/**
 * T-120's public executor. A fresh shell idempotency key is required because
 * one tool call runs more than one command, and the shell cache rejects a
 * reused key whose argv differs. The caller's key stays on this package.
 */
export const shellExecutor: ShellExecutor = executeShell

export function shellArgs(command: string, cwd: string, roots: readonly string[], timeoutMs: number): ShellArgs {
  return {
    command,
    cwd,
    timeout_ms: timeoutMs,
    roots: [...roots],
    org_domains: [],
    background: false,
  }
}

export function callShell(
  execute: ShellExecutor,
  command: string,
  cwd: string,
  roots: readonly string[],
  timeoutMs: number,
  signal: AbortSignal | undefined,
  logger: Logger,
): Promise<ToolResult> {
  return execute(shellArgs(command, cwd, roots, timeoutMs), {
    dryRun: false,
    idempotencyKey: createId('sh'),
    signal,
    logger,
  })
}

export interface ShellOutput {
  stdout: string
  exitCode: number | null
}

/** Stdout stays here so a caller can parse it and drop it. It is not logged. */
export function shellOutput(result: ToolResult): ShellOutput | undefined {
  if (!result.ok || result.error) return undefined
  if (typeof result.after !== 'object' || result.after === null) return undefined
  const record = result.after as Record<string, unknown>
  if (typeof record.stdout !== 'string') return undefined
  if (typeof record.exit_code !== 'number' && record.exit_code !== null) return undefined
  return { stdout: record.stdout, exitCode: record.exit_code }
}
