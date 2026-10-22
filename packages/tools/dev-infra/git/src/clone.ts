import path from 'node:path'
import type { TierEscalation } from '../../../../capability-spec/src/index.js'
import { createId, gateByGrant, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { mapOutput } from './command.js'
import { markCreated, remember } from './journal.js'
import { activeTriggers, evaluate, inside } from './policy.js'
import { refusingRemote, type GitRemote } from './remote.js'
import { ABORTED, SECRET_BLOCKED, applied, failed, preview, type PublicBefore } from './result.js'
import type { CommandRunner } from './runner.js'
import { shQuote } from './runner.js'
import { textIsSecret } from './scan.js'
import type { CloneArgs } from './schema.js'

const RULES: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

export interface CloneDeps {
  runner: CommandRunner
  remote?: GitRemote
}

export function cloneRules(): readonly TierEscalation[] {
  return RULES
}

export async function executeClone(args: CloneArgs, ctx: ToolContext, deps: CloneDeps): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', ABORTED, null)
  const dest = path.resolve(args.path)
  const parent = path.dirname(dest)
  const base = path.basename(dest)
  if (base === '.' || base === '..' || base.startsWith('-') || base.includes('..')) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the destination path is not usable', null)
  }
  const roots = ctx.grant?.roots ?? []
  const outside = !inside(dest, roots) || !inside(parent, roots)
  const gate = evaluate(1, RULES, activeTriggers({ outside }))
  const before: PublicBefore = {
    action: args.action,
    tier: gate.tier,
    escalations: gate.escalations,
    rung: args.action === 'init' ? 'T0' : 'T1',
  }
  if (args.url && textIsSecret(args.url)) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  const refused = gateByGrant(ctx.grant, { tier: gate.tier, triggers: gate.escalations }, ctx.dryRun, before)
  if (refused) return refused
  if (args.action === 'clone' && !args.url) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the url is not a plain git remote', null)
  if (ctx.dryRun) return preview(before, { command_kind: args.action, via: args.via })
  if (args.action === 'clone') {
    const outcome = await (deps.remote ?? refusingRemote).call({
      op: 'clone',
      via: args.via,
      remote: '',
      branch: '',
      url: args.url ?? '',
      dest,
      force: false,
      lease: false,
    })
    if (!outcome.ok) {
      return failed(false, outcome.code ?? 'E_UNSUPPORTED', outcome.explanation ?? 'this tool does not contact a remote', before)
    }
  } else {
    const output = await deps.runner.run(`git init -- ${shQuote(base)}`, parent, {
      timeoutMs: args.timeout_ms,
      grant: ctx.grant,
      signal: ctx.signal,
    })
    const failure = mapOutput(output, 'git', before)
    if (failure) return failure
  }
  const handle = createId('git')
  const marked = await markCreated(dest, handle)
  if (!marked) return applied(before, { created: true }, null, 'the clone did not create a git directory to mark')
  remember({ kind: 'remove', dir: dest }, handle)
  return applied(before, { created: true }, handle)
}
