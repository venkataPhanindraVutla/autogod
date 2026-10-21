import path from 'node:path'
import { readFile, stat } from 'node:fs/promises'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import type { RuntimeArgs } from './schema.js'
import { confirmTier, projectDir } from './gate.js'
import { isErrno, resolveInside } from './paths.js'
import {
  captureFile,
  handleId,
  openJournal,
  readSnapshot,
  restoreSnapshot,
  saveCaptures,
  type JournalEntry,
} from './journal.js'
import { joinArgv, nonZero, runPlanned, type CommandRunner } from './invoke.js'
import { applied, failed, finished } from './result.js'

const REFUSED: Record<string, string> = {
  conda: 'conda is not used in this build; pin runtimes with mise or create a venv',
  nvm: 'nvm is not used in this build; pin runtimes with mise',
  pyenv: 'pyenv is not used in this build; pin runtimes with mise',
  rbenv: 'rbenv is not used in this build; pin runtimes with mise',
}

const PIN_FILES = ['.tool-versions', 'mise.toml', '.mise.toml', '.python-version']

export async function executeRuntime(args: RuntimeArgs, ctx: ToolContext, runner: CommandRunner): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_DENIED', 'the call was aborted')
  if (args.global) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'global runtime installs are not performed by dev.env.runtime')
  if (args.manager && REFUSED[args.manager]) return failed(ctx.dryRun, 'E_UNSUPPORTED', REFUSED[args.manager]!)
  if (args.action === 'undo') return undo(args, ctx)
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 1, args.policy, !ctx.dryRun && args.action !== 'inspect')
  if ('result' in project) return project.result
  const denied = confirmTier(
    ctx.dryRun,
    1,
    project.tier,
    args.policy,
    project.tier > 1 ? ['path_outside_root'] : [],
    { tier: project.tier, action: args.action },
    'command policy refused path_outside_root',
  )
  if (denied) return denied
  if (args.action === 'inspect') return inspect(project.cwd, ctx.dryRun, project.tier)
  if (args.action === 'pin') return pin(args, ctx, runner, project.cwd, project.journal, project.tier)
  return venv(args, ctx, runner, project.cwd, project.journal, project.tier)
}

async function inspect(cwd: string, dryRun: boolean, tier: number): Promise<ToolResultBody> {
  const files: string[] = []
  for (const name of PIN_FILES) {
    try {
      const info = await stat(path.join(cwd, name))
      if (info.isFile()) files.push(name)
    } catch (error) {
      if (isErrno(error, 'ENOENT')) continue
      if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(dryRun, 'E_DENIED', 'the project directory could not be read')
      throw error
    }
  }
  return finished(dryRun, { files, tier }, { files, tier }, 'a read has nothing to undo')
}

async function pin(
  args: RuntimeArgs,
  ctx: ToolContext,
  runner: CommandRunner,
  cwd: string,
  journal: string | null,
  tier: number,
): Promise<ToolResultBody> {
  if (args.manager !== 'mise') return failed(ctx.dryRun, 'E_UNSUPPORTED', 'runtime pins use mise in this build')
  if (!args.language || !args.version) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a language and version are required')
  const command = joinArgv(['mise', 'use', '--pin', `${args.language}@${args.version}`])
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const summary = { tier, manager: 'mise', action: 'pin', language: args.language, version: args.version }
  return withFiles(args, ctx, runner, cwd, journal, command, summary, PIN_FILES.map((name) => path.join(cwd, name)))
}

async function venv(
  args: RuntimeArgs,
  ctx: ToolContext,
  runner: CommandRunner,
  cwd: string,
  journal: string | null,
  tier: number,
): Promise<ToolResultBody> {
  if (args.manager !== 'venv') return failed(ctx.dryRun, 'E_UNSUPPORTED', 'virtualenv creation uses venv in this build')
  if (!args.name) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a virtualenv name is required')
  const target = path.join(cwd, args.name)
  const inside = await resolveInside(args.roots, target)
  if (!inside) return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root', { tier: 3 })
  try {
    await stat(inside)
    return failed(ctx.dryRun, 'E_DENIED', 'the virtualenv directory already exists')
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) {
      if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(ctx.dryRun, 'E_DENIED', 'the project directory could not be read')
      throw error
    }
  }
  const command = joinArgv(['python3', '-m', 'venv', '--', args.name])
  if (!command) return failed(ctx.dryRun, 'E_DENIED', 'the value is not a single literal')
  const summary = { tier, manager: 'venv', action: 'venv', name: args.name }
  const captures = [{ entry: { abs: inside, absent: true, mode: null, kind: 'dir' as const }, bytes: null }]
  return runCaptured(args, ctx, runner, cwd, journal, command, summary, captures)
}

async function withFiles(
  args: RuntimeArgs,
  ctx: ToolContext,
  runner: CommandRunner,
  cwd: string,
  journal: string | null,
  command: string,
  summary: Record<string, unknown>,
  files: readonly string[],
): Promise<ToolResultBody> {
  const captures: { entry: JournalEntry; bytes: Buffer | null }[] = []
  if (!ctx.dryRun) {
    for (const file of files) {
      const captured = await captureFile(file)
      if (captured === 'denied') return failed(false, 'E_DENIED', 'the project file could not be read')
      captures.push(captured)
    }
  }
  return runCaptured(args, ctx, runner, cwd, journal, command, summary, captures)
}

async function runCaptured(
  args: RuntimeArgs,
  ctx: ToolContext,
  runner: CommandRunner,
  cwd: string,
  journal: string | null,
  command: string,
  summary: Record<string, unknown>,
  captures: readonly { entry: JournalEntry; bytes: Buffer | null }[],
): Promise<ToolResultBody> {
  const planned = {
    command,
    cwd,
    timeout_ms: args.timeout_ms,
    roots: args.roots,
    baseTier: 1 as const,
    tier: summary.tier as 1 | 2 | 3,
    policy: args.policy,
    summary,
  }
  if (ctx.dryRun) {
    const ran = await runPlanned(planned, ctx, runner)
    return ran.status === 'done' ? ran.result : failed(true, 'E_UNSUPPORTED', 'the executor did not run the command', summary)
  }
  if (!journal) return failed(false, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const opened = await openJournal(journal, 'rt')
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
  return applied(summary, { ...summary, exit_code: ran.exitCode }, opened.handle)
}

async function undo(args: RuntimeArgs, ctx: ToolContext): Promise<ToolResultBody> {
  if (!args.undo_handle) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an undo handle is required')
  const id = handleId('rt', args.undo_handle)
  if (!id) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle is not from dev.env.runtime')
  const project = await projectDir(args.roots, args.cwd, args.journal_dir, ctx.dryRun, 1, args.policy, true)
  if ('result' in project) return project.result
  if (!project.journal) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a mutation needs a journal directory')
  const snapshot = await readSnapshot(path.join(project.journal, id))
  if (!snapshot) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the undo handle does not match a journal snapshot')
  for (const entry of snapshot.entries) {
    const inside = await resolveInside(args.roots, entry.abs)
    if (!inside || inside !== entry.abs) return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root', { tier: 3 })
  }
  if (ctx.dryRun) return finished(true, { undo_handle: args.undo_handle, tier: project.tier }, { restored: true, tier: project.tier }, 'dry run applies nothing')
  try {
    await restoreSnapshot(snapshot)
  } catch (error) {
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(false, 'E_DENIED', 'the runtime change could not be restored')
    throw error
  }
  return finished(false, { undo_handle: args.undo_handle, tier: project.tier }, { restored: true, tier: project.tier }, 'the runtime change was restored from the backup')
}
