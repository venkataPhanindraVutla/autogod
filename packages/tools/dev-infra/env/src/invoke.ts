import {
  assessCommand,
  computeCommand,
  executeShell,
  shellCapability,
  shellGrantFrom,
  type ShellArgs,
  type ShellCall,
} from '../../shell/src/index.js'
import type { Tier } from '@omnis/capability-spec'
import { deniedForGrant, type ToolContext, type ToolResultBody, type TriggerId } from '@omnis/shared'
import { confirmTier, grantedRoots, note } from './gate.js'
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
  /** Capability floor. The grant is compared to the computed tier, never the other way round. */
  baseTier: Tier
  /** Floor plus a pipe-to-shell raise. Tier 3 does not spawn until the grant covers it. */
  tier: Tier
  /** The triggers behind a raise above the floor. The grant must carry them too. */
  triggers?: readonly TriggerId[]
  summary: Record<string, unknown>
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
  // The tool rule on the raise this tool computed. A dry run reports it and is not refused.
  const gate = confirmTier(ctx, planned.baseTier, planned.tier, planned.triggers ?? [], planned.summary)
  if (gate) return { status: 'done', result: gate }
  const shellArgs: ShellArgs = {
    command: planned.command,
    cwd: planned.cwd,
    timeout_ms: planned.timeout_ms,
    background: false,
    network: false,
  }
  // The command this tool built runs under the call's own grant, with the working directory added to the
  // roots (a macOS temp dir is spelled two ways). The grant is never widened.
  const base = shellGrantFrom(ctx.grant, planned.cwd)
  // A confirmed tier-3 script install is exactly "run a script the policy cannot read", which the shell reports as
  // path_outside_root. The tier-3 click already covered it (confirmTier above), so that one trigger is added; nothing else.
  const inner =
    base && planned.summary.pipe_to_shell === true && planned.tier >= 3 && base.tier >= 3 && !base.triggers.includes('path_outside_root')
      ? { ...base, triggers: [...base.triggers, 'path_outside_root' as const] }
      : base
  const decision = ctx.dryRun
    ? computeCommand(shellCapability, shellArgs, { roots: [...grantedRoots(ctx), planned.cwd], orgDomains: [] })
    : assessCommand(shellCapability, shellArgs, inner)
  // The shell's own base tier is not a raise; only what its triggers add is reported.
  if (ctx.dryRun && decision.action === 'allow' && decision.escalations.length > 0) note(ctx, decision.tier, decision.escalations)
  if (decision.action === 'deny') {
    const explanation = publicExplanation(decision.error?.explanation ?? 'command policy refused the command', planned.command)
    const refused =
      decision.error?.required_tier !== undefined
        ? deniedForGrant(
            { required_tier: decision.error.required_tier, required_triggers: decision.error.required_triggers ?? [], reason: 'tier' },
            ctx.dryRun,
            { ...planned.summary, tier: Math.max(planned.tier, decision.tier) },
          )
        : failed(ctx.dryRun, decision.error?.code ?? 'E_DENIED', explanation, { ...planned.summary, tier: Math.max(planned.tier, decision.tier) })
    return { status: 'done', result: refused }
  }
  if (ctx.dryRun) {
    return { status: 'done', result: preview(planned.summary, { ...planned.summary, tier: planned.tier }) }
  }
  let ran: ToolResultBody
  try {
    ran = await runner(shellArgs, {
      dryRun: false,
      idempotencyKey: ctx.idempotencyKey ? `${ctx.idempotencyKey}:cmd` : undefined,
      grant: inner,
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
