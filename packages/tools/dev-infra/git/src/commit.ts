import { rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createId } from '../../../../shared/src/index.js'
import type { TierEscalation } from '../../../../capability-spec/src/index.js'
import type { ToolContext, ToolResultBody } from '../../../../shared/src/index.js'
import { ifAborted, mapCommitOutput, mapOutput, requireIdentity } from './command.js'
import { ensureGitDir, remember } from './journal.js'
import { activeTriggers, evaluate, inside } from './policy.js'
import {
  NOTHING_STAGED,
  NOT_REPO,
  SECRET_BLOCKED,
  STATUS_UNDO,
  SYMLINK,
  TOO_LARGE,
  UNREADABLE,
  applied,
  failed,
  preview,
  type PublicBefore,
} from './result.js'
import type { CommandRequest, CommandRunner } from './runner.js'
import { shQuote } from './runner.js'
import { collectFiles, inspectFile, textIsSecret } from './scan.js'
import { isBranch, type CommitArgs } from './schema.js'

const RULES: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

export interface CommitDeps {
  runner: CommandRunner
}

function repoOutside(repo: string, roots: readonly string[]): boolean {
  return !inside(repo, roots)
}

async function scanTargets(files: readonly string[]): Promise<ToolResultBody | null> {
  for (const file of files) {
    const hit = await inspectFile(file)
    if (hit === 'secret') return failed(false, 'E_DENIED', SECRET_BLOCKED, null)
    if (hit === 'too-large') return failed(false, 'E_UNSUPPORTED', TOO_LARGE, null)
    if (hit === 'symlink') return failed(false, 'E_UNSUPPORTED', SYMLINK, null)
    if (hit === 'unreadable' || hit === 'missing') return failed(false, 'E_UNSUPPORTED', UNREADABLE, null)
  }
  return null
}

function hexSha(stdout: string): string | null {
  const sha = stdout.trim()
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null
}

export async function executeCommit(args: CommitArgs, ctx: ToolContext, deps: CommitDeps): Promise<ToolResultBody> {
  const early = ifAborted(ctx.signal, ctx.dryRun)
  if (early) return early
  const repo = path.resolve(args.repo)
  const outside = repoOutside(repo, args.roots) || (args.paths ?? []).some((rel) => !inside(path.resolve(repo, rel), args.roots))
  const gate = evaluate(1, RULES, activeTriggers({ outside }), args.policy)
  const before: PublicBefore = {
    action: args.action,
    tier: gate.tier,
    escalations: gate.escalations,
    rung: 'T0',
    ...(args.name ? { branch: args.name } : {}),
    ...(args.paths ? { paths: args.paths } : {}),
  }
  if (args.message && textIsSecret(args.message)) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  if (args.name && textIsSecret(args.name)) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  if ((args.paths ?? []).some((rel) => textIsSecret(rel))) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  if (gate.refusal) return failed(ctx.dryRun, 'E_DENIED', gate.refusal, before)
  if (args.action === 'stage') {
    const blocked = await scanTargets((args.paths ?? []).map((rel) => path.resolve(repo, rel)))
    if (blocked) return failed(ctx.dryRun, blocked.error?.code ?? 'E_DENIED', blocked.error?.explanation ?? SECRET_BLOCKED, before)
  }
  if (ctx.dryRun) return preview(before, { action: args.action })
  if (!(await ensureGitDir(repo))) return failed(false, 'E_UNSUPPORTED', NOT_REPO, before)
  const request: CommandRequest = {
    timeoutMs: args.timeout_ms,
    roots: args.roots,
    policy: args.policy,
    signal: ctx.signal,
  }
  if (args.action === 'status') return readStatus(repo, request, before, deps)
  if (args.action === 'branch') return createBranch(repo, args.name ?? '', request, before, deps)
  if (args.action === 'stage') return stage(repo, args.paths ?? [], request, before, deps)
  return commitStaged(repo, args.message ?? '', request, before, deps)
}

async function readStatus(
  repo: string,
  request: CommandRequest,
  before: PublicBefore,
  deps: CommitDeps,
): Promise<ToolResultBody> {
  const output = await deps.runner.run('git status --porcelain=v1 -b', repo, request)
  const failure = mapOutput(output, 'git', before)
  if (failure) return failure
  const files: { code: string; path: string }[] = []
  let branch = ''
  for (const line of output.stdout.split('\n')) {
    if (line.length === 0) continue
    if (line.startsWith('## ')) {
      branch = line.slice(3).split('...')[0]?.split(' ')[0] ?? ''
      continue
    }
    if (line.startsWith('"')) return failed(false, 'E_UNSUPPORTED', 'a status path could not be parsed', before)
    const code = line.slice(0, 2)
    const raw = line.slice(3)
    const filePath = raw.includes(' -> ') ? (raw.split(' -> ').pop() ?? raw) : raw
    files.push({ code, path: filePath })
  }
  return applied(before, { branch, files }, null, STATUS_UNDO)
}

async function createBranch(
  repo: string,
  name: string,
  request: CommandRequest,
  before: PublicBefore,
  deps: CommitDeps,
): Promise<ToolResultBody> {
  if (!isBranch(name)) return failed(false, 'E_UNSUPPORTED', 'the branch name is not usable', before)
  const current = await deps.runner.run('git rev-parse --abbrev-ref HEAD', repo, request)
  const failure = mapOutput(current, 'git', before)
  if (failure) return failure
  const previous = current.stdout.trim()
  if (!isBranch(previous)) return failed(false, 'E_UNSUPPORTED', 'the current branch cannot be restored', before)
  const created = await deps.runner.run(`git checkout -b ${shQuote(name)}`, repo, request)
  const createdFailure = mapOutput(created, 'git', before)
  if (createdFailure) return createdFailure
  const handle = remember({ kind: 'branch', repo, name, previous, roots: [...request.roots], request })
  return applied(before, { branch: name }, handle)
}

async function stage(
  repo: string,
  paths: readonly string[],
  request: CommandRequest,
  before: PublicBefore,
  deps: CommitDeps,
): Promise<ToolResultBody> {
  const files: string[] = []
  for (const rel of paths) {
    const abs = path.resolve(repo, rel)
    if (!inside(abs, [repo])) return failed(false, 'E_DENIED', 'confirmation is required for path_outside_root', before)
    const collected = await collectFiles(abs)
    if (collected === 'symlink') return failed(false, 'E_UNSUPPORTED', SYMLINK, before)
    if (collected === 'missing') return failed(false, 'E_UNSUPPORTED', UNREADABLE, before)
    files.push(...collected)
  }
  for (const file of files) {
    const hit = await inspectFile(file)
    if (hit === 'secret') return failed(false, 'E_DENIED', SECRET_BLOCKED, before)
    if (hit === 'too-large') return failed(false, 'E_UNSUPPORTED', TOO_LARGE, before)
    if (hit === 'symlink') return failed(false, 'E_UNSUPPORTED', SYMLINK, before)
    if (hit !== 'clean') return failed(false, 'E_UNSUPPORTED', UNREADABLE, before)
  }
  const output = await deps.runner.run(`git add -- ${paths.map((rel) => shQuote(rel)).join(' ')}`, repo, request)
  const failure = mapOutput(output, 'git', before)
  if (failure) return failure
  const handle = remember({ kind: 'unstage', repo, paths: [...paths], roots: [...request.roots], request })
  return applied(before, { staged: paths.length }, handle)
}

async function commitStaged(
  repo: string,
  message: string,
  request: CommandRequest,
  before: PublicBefore,
  deps: CommitDeps,
): Promise<ToolResultBody> {
  const listed = await deps.runner.run('git diff --cached --name-only', repo, request)
  const listFailure = mapOutput(listed, 'git', before)
  if (listFailure) return listFailure
  const names = listed.stdout.split('\n').filter((line) => line.length > 0)
  if (names.length === 0) return failed(false, 'E_DENIED', NOTHING_STAGED, before)
  if (names.some((name) => textIsSecret(name))) return failed(false, 'E_DENIED', SECRET_BLOCKED, before)
  if (names.some((name) => name.startsWith('"') || name.startsWith('-') || name.includes('..'))) {
    return failed(false, 'E_UNSUPPORTED', 'a staged path could not be parsed', before)
  }
  const abs = names.map((name) => path.resolve(repo, name))
  if (abs.some((file) => !inside(file, [repo]) || !inside(file, request.roots))) {
    return failed(false, 'E_DENIED', 'confirmation is required for path_outside_root', before)
  }
  const blocked = await scanTargets(abs)
  if (blocked) {
    return failed(false, blocked.error?.code ?? 'E_DENIED', blocked.error?.explanation ?? SECRET_BLOCKED, before)
  }
  const missing = await requireIdentity(deps.runner, repo, request, before)
  if (missing) return missing
  const head = await deps.runner.run('git rev-parse HEAD', repo, request)
  const previous = head.exitCode === 0 ? hexSha(head.stdout) : null
  const rel = `.git/omnis-commit-${createId('msg').slice(4)}`
  const messagePath = path.join(repo, rel)
  try {
    await writeFile(messagePath, message, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  } catch {
    return failed(false, 'E_UNSUPPORTED', UNREADABLE, before)
  }
  try {
    // The user's identity and hooks apply: no identity override, no hook bypass, no retry.
    const committed = await deps.runner.run(`git commit -F ${shQuote(rel)}`, repo, request)
    const failure = mapCommitOutput(committed, before)
    if (failure) return failure
  } finally {
    await rm(messagePath, { force: true })
  }
  if (!previous) return applied(before, { committed: true }, null, 'the first commit has no parent ref to restore')
  const handle = remember({ kind: 'reset', repo, sha: previous, roots: [...request.roots], request })
  return applied(before, { committed: true }, handle)
}

export function commitRules(): readonly TierEscalation[] {
  return RULES
}
