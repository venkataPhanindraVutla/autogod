import { lstat, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { TierEscalation } from '../../../../capability-spec/src/index.js'
import { gateByGrant, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { ifAborted, mapOutput, requireIdentity, summarizeFailure } from './command.js'
import { ensureGitDir, remember } from './journal.js'
import { activeTriggers, evaluate, inside } from './policy.js'
import {
  GIT_REJECTED,
  MARKERS,
  NO_MARKERS,
  NOT_REPO,
  SECRET_BLOCKED,
  TESTS_FAILED,
  TOO_LARGE,
  UNREADABLE,
  applied,
  failed,
  preview,
  stopped,
  type PublicBefore,
} from './result.js'
import type { CommandRequest, CommandRunner } from './runner.js'
import { shQuote, testCommand } from './runner.js'
import { textIsSecret } from './scan.js'
import type { ResolveArgs } from './schema.js'

const RULES: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]
const SCAN_LIMIT = 1_048_576

export interface ResolveDeps {
  runner: CommandRunner
}

/** Returns the resolved text, or null when a marker is missing or nested. */
export function applyConflict(text: string, rule: 'ours' | 'theirs'): string | null {
  const lines = text.split('\n')
  const out: string[] = []
  let saw = false
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (line.startsWith('<<<<<<<')) {
      saw = true
      const ours: string[] = []
      const theirs: string[] = []
      i += 1
      while (i < lines.length && lines[i] !== '=======') {
        const row = lines[i] ?? ''
        if (row.startsWith('<<<<<<<') || row.startsWith('>>>>>>>')) return null
        ours.push(row)
        i += 1
      }
      if (lines[i] !== '=======') return null
      i += 1
      while (i < lines.length && !(lines[i] ?? '').startsWith('>>>>>>>')) {
        const row = lines[i] ?? ''
        if (row.startsWith('<<<<<<<') || row === '=======') return null
        theirs.push(row)
        i += 1
      }
      if (i >= lines.length || !(lines[i] ?? '').startsWith('>>>>>>>')) return null
      i += 1
      out.push(...(rule === 'ours' ? ours : theirs))
      continue
    }
    if (line.startsWith('>>>>>>>') || line === '=======') return null
    out.push(line)
    i += 1
  }
  if (!saw) return null
  return out.join('\n')
}

function stillConflicted(text: string): boolean {
  return text.split('\n').some((line) => line.startsWith('<<<<<<<') || line.startsWith('>>>>>>>') || line === '=======')
}

export async function executeResolve(args: ResolveArgs, ctx: ToolContext, deps: ResolveDeps): Promise<ToolResultBody> {
  const early = ifAborted(ctx.signal, ctx.dryRun)
  if (early) return early
  const repo = path.resolve(args.repo)
  const absPaths = args.paths.map((rel) => path.resolve(repo, rel))
  const roots = ctx.grant?.roots ?? []
  const outside = !inside(repo, roots) || absPaths.some((file) => !inside(file, roots) || !inside(file, [repo]))
  const gate = evaluate(1, RULES, activeTriggers({ outside }))
  const before: PublicBefore = {
    action: 'resolve',
    tier: gate.tier,
    escalations: gate.escalations,
    rung: 'T0',
    paths: args.paths,
  }
  if (args.paths.some((rel) => textIsSecret(rel))) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
  const refused = gateByGrant(ctx.grant, { tier: gate.tier, triggers: gate.escalations }, ctx.dryRun, before)
  if (refused) return refused
  const replacements = new Map((args.replacements ?? []).map((item) => [item.path, item.content]))
  if (args.rule === 'manual') {
    for (const rel of args.paths) {
      if (!replacements.has(rel)) return failed(ctx.dryRun, 'E_UNSUPPORTED', MARKERS, before)
    }
  }
  const planned: { abs: string; next: string; body: string }[] = []
  for (let index = 0; index < args.paths.length; index += 1) {
    const rel = args.paths[index] ?? ''
    const abs = absPaths[index] ?? ''
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(abs)
    } catch {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', UNREADABLE, before)
    }
    if (st.isSymbolicLink() || !st.isFile()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'refusing to follow a symlink', before)
    if (st.size > SCAN_LIMIT) return failed(ctx.dryRun, 'E_UNSUPPORTED', TOO_LARGE, before)
    const body = await readFile(abs, 'utf8')
    const next = args.rule === 'manual' ? (replacements.get(rel) ?? null) : applyConflict(body, args.rule)
    if (next !== null && textIsSecret(next)) return failed(ctx.dryRun, 'E_DENIED', SECRET_BLOCKED, before)
    if (next === null || (args.rule === 'manual' && stillConflicted(next))) {
      const explanation = args.rule === 'manual' || body.includes('<<<<<<<') ? MARKERS : NO_MARKERS
      return failed(ctx.dryRun, 'E_UNSUPPORTED', explanation, before)
    }
    planned.push({ abs, next, body })
  }
  if (ctx.dryRun) {
    return preview(before, { rule: args.rule, test_runner: args.test_runner, files: args.paths.length })
  }
  if (!(await ensureGitDir(repo))) return failed(false, 'E_UNSUPPORTED', NOT_REPO, before)
  const request: CommandRequest = {
    timeoutMs: args.timeout_ms,
    grant: ctx.grant,
    signal: ctx.signal,
  }
  // Refuse before touching any file when the user's own identity is not set.
  if (args.finalize) {
    const missing = await requireIdentity(deps.runner, repo, request, before)
    if (missing) return missing
  }
  try {
    for (const item of planned) {
      await writeFile(item.abs, item.next, { encoding: 'utf8' })
    }
  } catch {
    return failed(false, 'E_UNSUPPORTED', UNREADABLE, before)
  }
  const tested = await deps.runner.run(testCommand(args.test_runner, args.test_script), repo, request)
  if (tested.code === 'E_TIMEOUT') return failed(false, 'E_TIMEOUT', 'the deadline elapsed before git finished', before)
  if (tested.exitCode !== 0) {
    try {
      for (const item of planned) await writeFile(item.abs, item.body)
    } catch {
      return failed(false, 'E_DENIED', TESTS_FAILED, before)
    }
    return failed(false, 'E_DENIED', TESTS_FAILED, before)
  }
  const handle = remember({
    kind: 'files',
    repo,
    files: planned.map((item) => ({ path: item.abs, body: item.body })),
  })
  const added = await deps.runner.run(`git add -- ${args.paths.map((rel) => shQuote(rel)).join(' ')}`, repo, request)
  const addFailure = mapOutput(added, 'git', before)
  if (addFailure) return stopped(before, { staged: false }, addFailure.error?.code ?? 'E_DENIED', addFailure.error?.explanation ?? 'git rejected the command', handle)
  if (!args.finalize) return applied(before, { staged: true, finalized: false }, handle)
  // The user's identity and hooks apply: no identity override, no hook bypass, no retry.
  const committed = await deps.runner.run(`git commit -m ${shQuote('Resolve conflicts')}`, repo, request)
  const commitFailure = mapOutput(committed, 'git', before)
  if (commitFailure) {
    const summary = commitFailure.error?.explanation === GIT_REJECTED ? summarizeFailure(committed) : ''
    const reason = 'the resolved files were staged and the commit was rejected'
    return stopped(before, { staged: true, finalized: false }, 'E_PARTIAL', summary ? `${reason}: ${summary}` : reason, handle)
  }
  return applied(before, { staged: true, finalized: true }, handle)
}

export function resolveRules(): readonly TierEscalation[] {
  return RULES
}
