import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import type { PkgArgs } from './schema.js'
import { confirmTier, place, projectDir } from './gate.js'
import { isErrno, resolveInside } from './paths.js'
import { captureFile, handleId, openJournal, readSnapshot, restoreSnapshot, saveCaptures, type JournalEntry } from './journal.js'
import { joinArgv, nonZero, runPlanned, type CommandRunner } from './invoke.js'
import { applied, failed, finished } from './result.js'

const REFUSED: Record<string, string> = {
  gem: 'gem is not used in this build; project packages use npm, pip, or cargo',
  composer: 'composer is not used in this build; project packages use npm, pip, or cargo',
  go: 'go is not used in this build; project packages use npm, pip, or cargo',
}

const MANIFESTS = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'requirements.txt', 'pyproject.toml', 'Cargo.toml', 'Cargo.lock']

export async function executePkg(args: PkgArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', 'the call was aborted')
  if (args.global) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'global package installs are not performed by dev.pkg.install')
  if (REFUSED[args.manager]) return failed(ctx.dryRun, 'E_UNSUPPORTED', REFUSED[args.manager]!)
  if (args.action === 'undo') return undo(args, ctx)
  const mutating = args.action !== 'audit'
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 1, args.policy, !ctx.dryRun && mutating)
  if ('result' in project) return project.result
  const denied = confirmTier(
    ctx.dryRun,
    1,
    project.tier,
    args.policy,
    project.tier > 1 ? ['path_outside_root'] : [],
    { tier: project.tier, manager: args.manager, action: args.action },
    'command policy refused path_outside_root',
  )
  if (denied) return denied
  const command = await argvFor(args, ctx.dryRun)
  if (typeof command !== 'string') return command
  const summary: Record<string, unknown> = {
    tier: project.tier,
    manager: args.manager,
    action: args.action,
    packages: args.packages ?? [],
  }
  const planned = {
    command,
    cwd: project.cwd,
    timeout_ms: args.timeout_ms,
    roots: args.roots,
    baseTier: 1 as const,
    tier: project.tier,
    policy: args.policy,
    summary,
  }
  if (ctx.dryRun || args.action === 'audit') {
    const ran = await runPlanned(planned, ctx, runner)
    if (ran.status === 'done') return ran.result
    return finished(false, summary, { ...summary, conflict: ran.conflict, vulnerable: ran.exitCode !== 0 }, 'a read has nothing to undo')
  }
  if (!project.journal) return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const captures: { entry: JournalEntry; bytes: Buffer | null }[] = []
  for (const name of MANIFESTS) {
    const captured = await captureFile(path.join(project.cwd, name))
    if (captured === 'denied') return failed(false, 'E_DENIED', 'the project file could not be read')
    captures.push(captured)
  }
  const opened = await openJournal(project.journal, 'pkg')
  await saveCaptures(opened.directory, captures, null)
  const snapshot = await readSnapshot(opened.directory)
  const ran = await runPlanned(planned, ctx, runner)
  if (ran.status === 'done') {
    if (snapshot) await restoreSnapshot(snapshot).catch(() => undefined)
    return ran.result
  }
  const bad = nonZero(ran.exitCode, ran.conflict, summary)
  if (bad) {
    if (snapshot) await restoreSnapshot(snapshot).catch(() => undefined)
    return bad
  }
  return applied(summary, { ...summary, exit_code: ran.exitCode, conflict: ran.conflict }, opened.handle)
}

async function argvFor(args: PkgArgs, dryRun: boolean): Promise<string | ToolResultBody> {
  const packages = args.packages ?? []
  if (args.action !== 'audit' && packages.length === 0) return failed(dryRun, 'E_UNSUPPORTED', 'a package name is required')
  if (args.manager === 'pip') {
    if (!args.venv) return failed(dryRun, 'E_UNSUPPORTED', 'pip installs run inside a project virtualenv and do not modify global libraries')
    const root = await place(args.roots, args.venv, dryRun, 1, args.policy)
    if ('result' in root) return root.result
    const bin = path.join(root.path, 'bin', 'pip')
    const pip = pipArgv(args.action, bin, packages)
    return pip ? joinArgv(pip) ?? failed(dryRun, 'E_DENIED', 'the value is not a single literal') : failed(dryRun, 'E_UNSUPPORTED', 'pip cannot audit in this build')
  }
  const argv = args.manager === 'npm' ? npmArgv(args.action, packages) : cargoArgv(args.action, packages)
  if (!argv) return failed(dryRun, 'E_UNSUPPORTED', 'that package action is not available for this manager')
  return joinArgv(argv) ?? failed(dryRun, 'E_DENIED', 'the value is not a single literal')
}

function npmArgv(action: PkgArgs['action'], packages: readonly string[]): string[] | null {
  if (action === 'install') return ['npm', 'install', '--no-fund', '--no-audit', '--', ...packages]
  if (action === 'pin') return ['npm', 'install', '--save-exact', '--no-fund', '--no-audit', '--', ...packages]
  if (action === 'update') return ['npm', 'update', '--', ...packages]
  if (action === 'remove') return ['npm', 'uninstall', '--', ...packages]
  if (action === 'audit') return ['npm', 'audit', '--json']
  return null
}

function pipArgv(action: PkgArgs['action'], bin: string, packages: readonly string[]): string[] | null {
  if (action === 'install' || action === 'pin') return [bin, 'install', '--disable-pip-version-check', '--', ...packages]
  if (action === 'update') return [bin, 'install', '--upgrade', '--disable-pip-version-check', '--', ...packages]
  if (action === 'remove') return [bin, 'uninstall', '--yes', '--disable-pip-version-check', '--', ...packages]
  if (action === 'audit') return [bin, 'check']
  return null
}

function cargoArgv(action: PkgArgs['action'], packages: readonly string[]): string[] | null {
  if (action === 'install' || action === 'pin') return ['cargo', 'add', '--', ...packages]
  if (action === 'update') return ['cargo', 'update', ...packages.flatMap((name) => ['-p', name])]
  if (action === 'remove') return ['cargo', 'remove', '--', ...packages]
  if (action === 'audit') return ['cargo', 'audit']
  return null
}

async function undo(args: PkgArgs, ctx: ToolContext): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('pkg', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.pkg.install')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 1, args.policy, true)
  if ('result' in project || !project.journal) {
    return 'result' in project ? project.result : failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  }
  const snapshot = await readSnapshot(path.join(project.journal, id))
  if (!snapshot) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  for (const entry of snapshot.entries) {
    const inside = await resolveInside(args.roots, entry.abs)
    if (!inside || inside !== entry.abs) return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root', { tier: 3 })
  }
  if (ctx.dryRun) return finished(true, { tier: project.tier }, { restored: true, tier: project.tier }, 'dry run applies nothing')
  try {
    await restoreSnapshot(snapshot)
  } catch (error) {
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(false, 'E_DENIED', 'the package manifest could not be restored')
    throw error
  }
  return finished(false, { tier: project.tier }, { restored: true, tier: project.tier }, 'the package manifests were restored from the backup')
}
