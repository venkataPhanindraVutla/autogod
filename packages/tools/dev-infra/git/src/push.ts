import path from 'node:path'
import type { TierEscalation } from '../../../../capability-spec/src/index.js'
import { gateByGrant, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { computeCommand, contextOf, type ShellArgs } from '../../shell/src/index.js'
import { pushCapability } from './capabilities.js'
import { ifAborted } from './command.js'
import { ensureGitDir } from './journal.js'
import { inside } from './policy.js'
import { NOT_REPO, PUSH_UNDO, SECRET_BLOCKED, applied, failed, preview, type PublicBefore } from './result.js'
import { refusingRemote, type GitRemote } from './remote.js'
import { shQuote } from './runner.js'
import { textIsSecret } from './scan.js'
import type { PushArgs } from './schema.js'

const RULES: readonly TierEscalation[] = [
  { trigger: 'git_force_push', raise_to: 3 },
  { trigger: 'path_outside_root', raise_to: 3 },
]

export interface PushDeps {
  remote?: GitRemote
}

/**
 * The shell policy sees these tokens. `--force` matches `git_force_push`.
 * `--force-with-lease` does not. The string is never passed to executeShell.
 */
export function pushCommand(args: Pick<PushArgs, 'action' | 'remote' | 'branch' | 'force' | 'lease'>): string {
  const verb = args.action === 'push' ? 'push' : args.action === 'sync' ? 'pull' : args.action
  const flags =
    args.action === 'push'
      ? [args.force ? '--force' : '', args.lease ? '--force-with-lease' : ''].filter((flag) => flag.length > 0)
      : []
  return ['git', verb, ...flags, '--', shQuote(args.remote), shQuote(args.branch)].join(' ')
}

export function pushRules(): readonly TierEscalation[] {
  return RULES
}

export async function executePush(args: PushArgs, ctx: ToolContext, deps: PushDeps = {}): Promise<ToolResultBody> {
  const early = ifAborted(ctx.signal, ctx.dryRun)
  if (early) return early
  const repo = path.resolve(args.repo)
  const roots = ctx.grant?.roots ?? []
  const outside = !inside(repo, roots)
  const shellArgs: ShellArgs = {
    command: pushCommand(args),
    cwd: repo,
    timeout_ms: args.timeout_ms,
    background: false,
    network: false,
  }
  // The shell's own reading of the push command (--force is a force push) plus the repo placement.
  const decision = computeCommand(pushCapability, shellArgs, contextOf(ctx.grant))
  let tier = decision.tier
  const escalations = [...decision.escalations]
  if (outside && !escalations.includes('path_outside_root')) {
    escalations.push('path_outside_root')
    if (tier < 3) tier = 3
  }
  const before: PublicBefore = {
    action: args.action,
    tier,
    escalations,
    rung: 'T1',
    remote: args.remote,
    branch: args.branch,
    force: args.force,
  }
  if (textIsSecret(args.remote) || textIsSecret(args.branch)) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  if (decision.action === 'deny') {
    return failed(ctx.dryRun, decision.error?.code ?? 'E_DENIED', decision.error?.explanation ?? 'the command was refused', before)
  }
  const refused = gateByGrant(ctx.grant, { tier, triggers: escalations }, ctx.dryRun, before)
  if (refused) return refused
  if (ctx.dryRun) {
    return preview(before, { action: args.action, remote: args.remote, branch: args.branch, force: args.force, lease: args.lease })
  }
  if (!(await ensureGitDir(repo))) return failed(false, 'E_UNSUPPORTED', NOT_REPO, before)
  const outcome = await (deps.remote ?? refusingRemote).call({
    op: args.action,
    via: 'git',
    remote: args.remote,
    branch: args.branch,
    url: '',
    dest: repo,
    force: args.force,
    lease: args.lease,
  })
  if (!outcome.ok) {
    return failed(false, outcome.code ?? 'E_UNSUPPORTED', outcome.explanation ?? 'this tool does not contact a remote', before)
  }
  return applied(before, { accepted: true, force: args.force, lease: args.lease }, null, PUSH_UNDO)
}
