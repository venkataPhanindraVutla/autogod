import { realpath } from 'node:fs/promises'
import type { ErrorCode, ToolResultBody } from './deps.js'
import { createId } from './deps.js'
import { isAbsolutePath } from '../../../../shared/src/platform/index.js'
import { executeShell, toolGrant, toolSandbox, type ShellArgs } from '../../shell/src/index.js'

function firstLine(stdout: string): string {
  return stdout.replaceAll('\r', '').split('\n')[0]?.trim() ?? ''
}

function shellText(result: ToolResultBody): { code: number | null; stdout: string } | { error: ErrorCode } {
  if (!result.ok) return { error: result.error?.code ?? 'E_UNSUPPORTED' }
  if (typeof result.after !== 'object' || result.after === null) return { error: 'E_UNSUPPORTED' }
  const after = result.after as { stdout?: unknown; exit_code?: unknown }
  return {
    code: typeof after.exit_code === 'number' ? after.exit_code : null,
    stdout: typeof after.stdout === 'string' ? after.stdout : '',
  }
}

/**
 * The worktree root comes from git through the dev shell's public executor.
 * The command is a fixed argv with no caller text, so it cannot carry a pattern.
 */
async function shellRoots(cwd: string, roots: readonly string[]): Promise<string[]> {
  const granted = new Set<string>(roots)
  granted.add(cwd)
  for (const root of roots) {
    try {
      granted.add(await realpath(root))
    } catch {
      // A missing root is not a shell cwd.
    }
  }
  try {
    granted.add(await realpath(cwd))
  } catch {
    // cwd was already checked by the caller.
  }
  return [...granted]
}

function gitArgs(command: string, cwd: string): ShellArgs {
  return { command, cwd, timeout_ms: 8000, background: false, network: false }
}

export async function gitWorktreeRoot(
  cwd: string,
  roots: readonly string[],
  signal: AbortSignal | undefined,
): Promise<{ ok: true; root: string } | { ok: false; code: ErrorCode; explanation: string }> {
  // macOS temp dirs are symlinks (/var → /private/var). The shell compares
  // paths lexically, so the grant has to include both spellings or git is refused.
  const shellGrant = await shellRoots(cwd, roots)
  // Both checks only read the repository: nothing outside temp is writable and there is no network.
  const readOnly = toolSandbox([])
  const inside = await executeShell(
    gitArgs('git rev-parse --is-inside-work-tree', cwd),
    { dryRun: false, idempotencyKey: createId('git'), grant: toolGrant(gitArgs('git rev-parse --is-inside-work-tree', cwd), shellGrant, 'base'), sandbox: readOnly, signal },
  )
  const insideText = shellText(inside)
  if ('error' in insideText) {
    const explanation =
      insideText.error === 'E_TIMEOUT' ? 'the worktree check timed out' : 'the worktree check was refused'
    return { ok: false, code: insideText.error, explanation }
  }
  if (insideText.code !== 0 || firstLine(insideText.stdout) !== 'true') {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the directory is not a git worktree' }
  }

  const top = await executeShell(
    gitArgs('git rev-parse --show-toplevel', cwd),
    { dryRun: false, idempotencyKey: createId('git'), grant: toolGrant(gitArgs('git rev-parse --show-toplevel', cwd), shellGrant, 'base'), sandbox: readOnly, signal },
  )
  const topText = shellText(top)
  if ('error' in topText) {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the directory is not a git worktree' }
  }
  if (topText.code !== 0) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the directory is not a git worktree' }
  const printed = firstLine(topText.stdout)
  if (!isAbsolutePath(printed)) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the directory is not a git worktree' }
  const [expected, actual] = await Promise.all([realpath(cwd), realpath(printed)])
  if (expected !== actual) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'the path is not the git worktree root' }
  return { ok: true, root: actual }
}
