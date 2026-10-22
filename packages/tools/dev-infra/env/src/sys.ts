import path from 'node:path'
import { currentPlatform, type PlatformOs } from '@omnis/shared/platform'
import type { Tier } from '@omnis/capability-spec'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import type { SysArgs } from './schema.js'
import { confirmTier, projectDir } from './gate.js'
import { isErrno, resolveInside } from './paths.js'
import { handleId, openJournal, readSnapshot, saveCaptures } from './journal.js'
import { joinArgv, nonZero, runPlanned, type CommandRunner } from './invoke.js'
import { applied, failed, finished } from './result.js'

type Manager = SysArgs['manager']
type Privileged = 'apt' | 'dnf'

const OS_NAME: Record<PlatformOs, string> = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }

/** The system package manager each OS supports in this build; everything else says why it cannot run. */
function unsupportedManager(manager: Manager, os: PlatformOs): string | null {
  if (os === 'darwin') return manager === 'homebrew' ? null : `${manager} is not the macOS system package manager`
  if (os === 'linux') {
    if (manager === 'apt' || manager === 'dnf') return null
    return `${manager === 'homebrew' ? 'Homebrew' : manager} is not a system package manager used on Linux: use apt or dnf`
  }
  if (manager === 'winget') return null
  return `${manager === 'homebrew' ? 'Homebrew' : manager} is not the Windows system package manager: use winget`
}

const URL = /^https:\/\/[A-Za-z0-9._~:/#%+=@-]+$/

export async function executeSys(
  args: SysArgs,
  ctx: ToolContext,
  runner: CommandRunner,
  os: PlatformOs = currentPlatform().os,
): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', 'the call was aborted')
  if (args.manager === 'script') return script(args, ctx, runner)
  const unsupported = unsupportedManager(args.manager, os)
  if (unsupported) return failed(ctx.dryRun, 'E_UNSUPPORTED', unsupported)
  if (args.manager === 'apt' || args.manager === 'dnf') return privileged(args, args.manager, ctx, runner)
  if (args.manager === 'winget') return winget(args, ctx, runner)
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

/**
 * apt-get and dnf through `pkexec` (ADR-0010 §7). Installing, upgrading and removing system
 * packages needs root, which is tier 3: the elevation is a polkit prompt on the user's desktop,
 * and the tool does not run until the caller's policy allows tier 3. A query only reads.
 */
function privilegedCommand(manager: Privileged, action: SysArgs['action'], packages: readonly string[]): string | null {
  if (action === 'query') return joinArgv(manager === 'apt' ? ['dpkg', '-s', ...packages] : ['rpm', '-q', ...packages])
  if (manager === 'apt') {
    const verb = action === 'upgrade' ? ['install', '--only-upgrade'] : action === 'uninstall' ? ['remove'] : ['install']
    return joinArgv(['pkexec', 'env', 'DEBIAN_FRONTEND=noninteractive', 'apt-get', ...verb, '-y', ...packages])
  }
  const verb = action === 'upgrade' ? 'upgrade' : action === 'uninstall' ? 'remove' : 'install'
  return joinArgv(['pkexec', 'dnf', verb, '-y', ...packages])
}

async function privileged(args: SysArgs, manager: Privileged, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (args.action === 'undo') return undoPrivileged(args, ctx, runner)
  const packages = args.packages ?? []
  if (packages.length === 0) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a package name is required')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, false)
  if ('result' in project) return project.result
  const reading = args.action === 'query'
  const tier: Tier = reading ? (project.tier > 2 ? project.tier : 2) : 3
  const summary: Record<string, unknown> = { tier, manager, action: args.action, packages, elevation: reading ? 'none' : 'pkexec' }
  const denied = confirmTier(
    ctx.dryRun,
    2,
    tier,
    args.policy,
    reading && tier > 2 ? ['path_outside_root'] : [],
    summary,
    reading ? 'command policy refused path_outside_root' : 'a system package change needs root and is tier 3: it was not confirmed',
  )
  if (denied) return denied
  if (!ctx.dryRun && args.action === 'install' && !args.journal_dir) {
    return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const command = privilegedCommand(manager, args.action, packages)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  if (reading) return finished(false, summary, { ...summary, found: ran.exitCode === 0 }, 'a read has nothing to undo')
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  if (args.action !== 'install') {
    return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'a system package change other than install has no restore snapshot')
  }
  const journal = await resolveInside(args.roots, args.journal_dir ?? '')
  if (!journal || !args.journal_dir) return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const opened = await openJournal(journal, 'sys')
  await saveCaptures(opened.directory, [], { manager, packages })
  return applied(summary, { ...summary, exit_code: ran.exitCode }, opened.handle)
}

/**
 * winget (ADR-0010 §7, T-401). A user-scope install changes only this account and is tier 2; a
 * machine-scope one raises a UAC prompt and is tier 3, so it does not run until the caller's policy
 * allows it. Package ids are matched exactly (`-e --id`), never searched by name. The commands run
 * through the dev shell (Git Bash), where `winget` resolves through PATH and PATHEXT.
 */
function wingetCommand(action: SysArgs['action'], packages: readonly string[], scope: 'user' | 'machine'): string | null {
  const common = ['--disable-interactivity']
  const agree = ['--accept-source-agreements']
  const lines: (string | null)[] = packages.map((id) => {
    if (action === 'query') return joinArgv(['winget', 'list', '--id', id, '-e', ...agree, ...common])
    if (action === 'upgrade') return joinArgv(['winget', 'upgrade', '--id', id, '-e', '--silent', '--accept-package-agreements', ...agree, ...common])
    if (action === 'uninstall') return joinArgv(['winget', 'uninstall', '--id', id, '-e', '--silent', '--scope', scope, ...common])
    return joinArgv(['winget', 'install', '--id', id, '-e', '--silent', '--accept-package-agreements', ...agree, '--scope', scope, ...common])
  })
  return lines.some((line) => line === null) ? null : lines.join(' && ')
}

async function winget(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (args.action === 'undo') return undoWinget(args, ctx, runner)
  const packages = args.packages ?? []
  if (packages.length === 0) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a package name is required')
  const scope = args.scope ?? 'user'
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, false)
  if ('result' in project) return project.result
  const reading = args.action === 'query'
  const elevated = !reading && scope === 'machine'
  const tier: Tier = elevated ? 3 : project.tier > 2 ? project.tier : 2
  const summary: Record<string, unknown> = { tier, manager: 'winget', action: args.action, packages, scope: reading ? undefined : scope, elevation: elevated ? 'uac' : 'none' }
  const denied = confirmTier(
    ctx.dryRun,
    2,
    tier,
    args.policy,
    !elevated && tier > 2 ? ['path_outside_root'] : [],
    summary,
    elevated ? 'a machine-scope install needs elevation and is tier 3: it was not confirmed' : 'command policy refused path_outside_root',
  )
  if (denied) return denied
  if (!ctx.dryRun && args.action === 'install' && !args.journal_dir) {
    return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const command = wingetCommand(args.action, packages, scope)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  if (reading) return finished(false, summary, { ...summary, found: ran.exitCode === 0 }, 'a read has nothing to undo')
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  if (args.action !== 'install') {
    return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'winget keeps no restore snapshot for an upgrade or a removal')
  }
  const journal = await resolveInside(args.roots, args.journal_dir ?? '')
  if (!journal || !args.journal_dir) return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const opened = await openJournal(journal, 'sys')
  await saveCaptures(opened.directory, [], { manager: 'winget', packages, scope })
  return applied(summary, { ...summary, exit_code: ran.exitCode }, opened.handle)
}

async function undoWinget(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('sys', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.sys.install')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, true)
  if ('result' in project || !project.journal) {
    return 'result' in project ? project.result : failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const snapshot = await readSnapshot(path.join(project.journal, id))
  if (!snapshot?.plan || snapshot.plan.manager !== 'winget' || snapshot.plan.packages.length === 0) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  }
  const scope = snapshot.plan.scope === 'machine' ? 'machine' : 'user'
  const tier: Tier = scope === 'machine' ? 3 : 2
  const summary = { tier, manager: 'winget', action: 'uninstall', packages: snapshot.plan.packages, scope, elevation: scope === 'machine' ? 'uac' : 'none' }
  const denied = confirmTier(ctx.dryRun, 2, tier, args.policy, [], summary, 'removing a machine-scope package needs elevation and is tier 3: it was not confirmed')
  if (denied) return denied
  const command = wingetCommand('uninstall', snapshot.plan.packages, scope)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'the system package undo already ran')
}

async function undoPrivileged(args: SysArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('sys', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.sys.install')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 2, args.policy, true)
  if ('result' in project || !project.journal) {
    return 'result' in project ? project.result : failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const snapshot = await readSnapshot(path.join(project.journal, id))
  const manager = snapshot?.plan?.manager
  if (!snapshot?.plan || (manager !== 'apt' && manager !== 'dnf') || manager !== args.manager || snapshot.plan.packages.length === 0) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  }
  const summary = { tier: 3, manager, action: 'uninstall', packages: snapshot.plan.packages, elevation: 'pkexec' }
  const denied = confirmTier(ctx.dryRun, 2, 3, args.policy, [], summary, 'removing system packages needs root and is tier 3: it was not confirmed')
  if (denied) return denied
  const command = privilegedCommand(manager, 'uninstall', snapshot.plan.packages)
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const ran = await runPlanned(
    { command, cwd: project.cwd, timeout_ms: args.timeout_ms, roots: args.roots, baseTier: 2, tier: 3, policy: args.policy, summary },
    ctx,
    runner,
  )
  if (ran.status === 'done') return ran.result
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) return bad
  return finished(false, summary, { ...summary, exit_code: ran.exitCode }, 'the system package undo already ran')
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
