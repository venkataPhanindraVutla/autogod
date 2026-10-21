import path from 'node:path'
import type { Tier } from '@omnis/capability-spec'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import type { SysArgs } from './schema.js'
import { confirmTier, projectDir } from './gate.js'
import { isErrno, resolveInside } from './paths.js'
import { handleId, openJournal, readSnapshot, saveCaptures } from './journal.js'
import { joinArgv, nonZero, runPlanned, type CommandRunner } from './invoke.js'
import { applied, failed, finished } from './result.js'

const OTHER: Record<string, string> = {
  apt: 'apt is not the macOS system package manager',
  winget: 'winget is not the macOS system package manager',
  choco: 'choco is not the macOS system package manager',
}

const URL = /^https:\/\/[A-Za-z0-9._~:/#%+=@-]+$/

export async function executeSys(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', 'the call was aborted')
  if (args.manager === 'script') return script(args, ctx, runner)
  if (OTHER[args.manager]) return failed(ctx.dryRun, 'E_UNSUPPORTED', OTHER[args.manager]!)
  if (process.platform !== 'darwin') {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'Homebrew installs are implemented for macOS in this build')
  }
  if (args.action === 'undo') return undo(args, ctx, runner)
  const packages = args.packages ?? []
  if (packages.length === 0) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a package name is required')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, false)
  if ('result' in project) return project.result
  const tier: Tier = project.tier > 2 ? project.tier : 2
  const summary: Record<string, unknown> = { tier, manager: 'homebrew', action: args.action, packages }
  const denied = confirmTier(
    ctx.dryRun,
    2,
    tier,
    args.policy,
    tier > 2 ? ['path_outside_root'] : [],
    summary,
    'command policy refused path_outside_root',
  )
  if (denied) return denied
  if (!ctx.dryRun && args.action === 'install' && !args.journal_dir) {
    return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const command = brew(args.action, packages)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  if (args.action === 'query') {
    return finished(false, summary, { ...summary, found: ran.exitCode === 0 }, 'a read has nothing to undo')
  }
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  if (args.action === 'upgrade') return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'an upgrade does not snapshot the previous formula')
  if (args.action === 'uninstall') return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'removing a system package has no restore snapshot')
  const journal = await resolveInside(args.roots, args.journal_dir ?? '')
  if (!journal || !args.journal_dir) return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const opened = await openJournal(journal, 'sys')
  await saveCaptures(opened.directory, [], { manager: 'homebrew', packages })
  return applied(summary, { ...summary, exit_code: ran.exitCode }, opened.handle)
}

async function script(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  const summary: Record<string, unknown> = { tier: 3, pipe_to_shell: true, manager: 'script', action: args.action }
  const denied = confirmTier(ctx.dryRun, 2, 3, args.policy, [], summary, 'curl-pipe-to-shell is tier 3 and was not confirmed')
  if (denied) return denied
  if (args.action !== 'install' && args.action !== 'upgrade') {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a pipe-to-shell installer can only be invoked as an install')
  }
  if (!args.script_url || !URL.test(args.script_url)) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a pipe-to-shell installer requires an https URL')
  }
  const project = await projectDir(args.roots, args.cwd, undefined, ctx.dryRun, 2, args.policy, false)
  if ('result' in project) return project.result
  const head = joinArgv(['curl', '-fsSL', '--', args.script_url])
  if (!head) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    {
      command: `${head} | sh`,
      cwd: project.cwd,
      timeout_ms: args.timeout_ms,
      roots: args.roots,
      baseTier: 2,
      tier: 3,
      policy: args.policy,
      summary,
    },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'a pipe-to-shell installer has no undo snapshot')
}

function brew(action: SysArgs['action'], packages: readonly string[]): string | null {
  const verb = action === 'query' ? 'info' : action === 'upgrade' ? 'upgrade' : action === 'uninstall' ? 'uninstall' : 'install'
  const argv = ['env', 'NONINTERACTIVE=1', 'HOMEBREW_NO_AUTO_UPDATE=1', 'brew', verb]
  if (action === 'query') argv.push('--json=v2', ...packages)
  else argv.push('--formula', ...packages)
  return joinArgv(argv)
}

async function undo(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('sys', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.sys.install')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, true)
  if ('result' in project || !project.journal) {
    return 'result' in project ? project.result : failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const snapshot = await readSnapshot(path.join(project.journal, id))
  if (!snapshot?.plan || snapshot.plan.manager !== 'homebrew' || snapshot.plan.packages.length === 0) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  }
  for (const entry of snapshot.entries) {
    const inside = await resolveInside(args.roots, entry.abs)
    if (!inside || inside !== entry.abs) return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root', { tier: 3 })
  }
  const summary = { tier: 2, manager: 'homebrew', action: 'uninstall', packages: snapshot.plan.packages }
  const command = brew('uninstall', snapshot.plan.packages)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier: 2, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'the system package undo already ran')
}
