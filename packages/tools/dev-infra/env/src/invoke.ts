import {
  assessCommand,
  executeShell,
  shellCapability,
  type ShellArgs,
  type ShellCall,
} from '../../shell/src/index.js'
import type { Tier } from '@omnis/capability-spec'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import type { Policy } from './schema.js'
import { confirmTier } from './gate.js'
import { failed, preview } from './result.js'

/**
 * The dev shell owns the PTY and the command policy. This package builds
 * argv and calls that executor; it does not spawn a second shell.
 */
export type CommandRunner = (args: ShellArgs, call: ShellCall) => Promise<ToolResultBody>

export const commandRunner: CommandRunner = executeShell

export function quote(word: string): string | null {
  if (word.length === 0 || word.includes("'") || word.includes('\0') || /[\r\n]/.test(word)) return null
  return `'${word}'`
}

export function joinArgv(argv: readonly string[]): string | null {
  const quoted: string[] = []
  for (const word of argv) {
    const next = quote(word)
    if (!next) return null
    quoted.push(next)
  }
  return quoted.join(' ')
}

export interface Planned {
  command: string
  cwd: string
  timeout_ms: number
  roots: readonly string[]
  /** Capability floor. The shell ceiling cannot lower it. */
  baseTier: Tier
  /** Floor plus a pipe-to-shell raise. Tier 3 does not spawn until policy allows it. */
  tier: Tier
  policy?: Policy
  summary: Record<string, unknown>
}

function shellPolicy(tier: Tier, policy: Policy | undefined, pipeToShell: boolean): Policy | undefined {
  if (!policy || policy.allowed_tier < tier) return undefined
  // The confirmed tier-3 install is exactly "run a script the policy cannot read", which the shell
  // reports as path_outside_root. The confirmation already covers it; nothing else is added.
  if (pipeToShell && tier >= 3 && !policy.triggers.includes('path_outside_root')) {
    return { ...policy, triggers: [...policy.triggers, 'path_outside_root'] }
  }
  return policy
}

const VERSION_LINE = /^([a-z]+)\s+(\d+\.\d+(?:\.\d+)?)\b/

function versionsOf(text: string): { language: string; version: string }[] {
  const found: { language: string; version: string }[] = []
  for (const line of text.split('\n')) {
    const match = VERSION_LINE.exec(line.trim())
    if (!match) continue
    found.push({ language: match[1]!, version: match[2]! })
  }
  return found
}

function publicExplanation(explanation: string, command: string): string {
  if (command.length > 0 && explanation.includes(command)) return 'the executor refused the command'
  return explanation
}

export function nonZero(exitCode: number, conflict: boolean, summary: Record<string, unknown>): ToolResultBody | null {
  if (exitCode === 0 && !conflict) return null
  return failed(
    false,
    'E_UNSUPPORTED',
    conflict ? 'the package manager reported a dependency conflict' : 'the command did not confirm the change',
    summary,
  )
}

export type PlannedRun =
  | { status: 'done'; result: ToolResultBody }
  | { status: 'ran'; conflict: boolean; exitCode: number; versions: { language: string; version: string }[] }

export async function runPlanned(planned: Planned, ctx: ToolContext, runner: CommandRunner): Promise<PlannedRun> {
  if (ctx.signal?.aborted) {
    return { status: 'done', result: failed(ctx.dryRun, 'E_DENIED', 'the call was aborted', planned.summary) }
  }
  // A dry run is the tier-3 preview. A live raise still needs policy.allowed_tier.
  if (!(ctx.dryRun && planned.tier > planned.baseTier)) {
    const gate = confirmTier(
      ctx.dryRun,
      planned.baseTier,
      planned.tier,
      planned.policy,
      [],
      planned.summary,
      'the raised tier was not confirmed',
    )
    if (gate) return { status: 'done', result: gate }
  }
  const shellArgs: ShellArgs = {
    command: planned.command,
    cwd: planned.cwd,
    timeout_ms: planned.timeout_ms,
    // macOS tmpdir is /var/folders, which realpath rewrites to /private/var.
    // The granted root string and the resolved cwd must both count, or a
    // temp-dir command looks like path_outside_root.
    roots: [...planned.roots, planned.cwd],
    org_domains: [],
    background: false,
    policy: shellPolicy(planned.tier, planned.policy, planned.summary.pipe_to_shell === true),
  }
  const decision = assessCommand(shellCapability, shellArgs)
  if (decision.action === 'deny') {
    return {
      status: 'done',
      result: failed(
        ctx.dryRun,
        decision.error?.code ?? 'E_DENIED',
        publicExplanation(decision.error?.explanation ?? 'command policy refused the command', planned.command),
        { ...planned.summary, tier: Math.max(planned.tier, decision.tier) },
      ),
    }
  }
  if (ctx.dryRun) {
    return { status: 'done', result: preview(planned.summary, { ...planned.summary, tier: planned.tier }) }
  }
  let ran: ToolResultBody
  try {
    ran = await runner(shellArgs, {
      dryRun: false,
      idempotencyKey: ctx.idempotencyKey ? `${ctx.idempotencyKey}:cmd` : undefined,
      signal: ctx.signal,
    })
  } catch {
    return { status: 'done', result: failed(false, 'E_UNSUPPORTED', 'the executor did not run the command', planned.summary) }
  }
  if (!ran.ok) {
    return {
      status: 'done',
      result: failed(
        false,
        ran.error?.code ?? 'E_UNSUPPORTED',
        publicExplanation(ran.error?.explanation ?? 'the executor did not run the command', planned.command),
        planned.summary,
      ),
    }
  }
  const after = ran.after
  const exitCode =
    typeof after === 'object' && after !== null && 'exit_code' in after && typeof after.exit_code === 'number'
      ? after.exit_code
      : null
  if (exitCode === null) {
    return { status: 'done', result: failed(false, 'E_UNSUPPORTED', 'the executor did not report an exit code', planned.summary) }
  }
  const stdout = typeof after === 'object' && after !== null && 'stdout' in after && typeof after.stdout === 'string' ? after.stdout : ''
  const stderr = typeof after === 'object' && after !== null && 'stderr' in after && typeof after.stderr === 'string' ? after.stderr : ''
  const conflict = /ERESOLVE|could not resolve|version conflict|dependency conflict/i.test(`${stdout}\n${stderr}`)
  if (exitCode === 127) {
    return { status: 'done', result: failed(false, 'E_UNSUPPORTED', 'the command is not installed', planned.summary) }
  }
  return { status: 'ran', conflict, exitCode, versions: versionsOf(stdout) }
}
