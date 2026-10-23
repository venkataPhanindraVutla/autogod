import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ErrorCode, Logger, ToolContext, ToolDefinition, ToolResultBody } from './deps.js'
import { defineTool, grantRootedArgs, withGrantRoots } from './deps.js'
import { CodexExecArgsSchema, codexExecCapability, jsonSchema, type CodexExecArgs } from './capabilities.js'
import { loadJournal, markConsumed, newHandle, saveJournal, type Journal, type JournalFile } from './journal.js'
import { recall, remember, requireLiveKey } from './idempotency.js'
import { note } from './log.js'
import { mapErrno, relativeTo, resolveInside, resolveRelativeInside } from './paths.js'
import { applied, failed, preview, unchanged } from './result.js'
import { sha256 } from './refactor-apply.js'
import { gitWorktreeRoot } from './worktree.js'

const MAX_BYTES = 1_000_000
const MAX_EDITS = 200

export interface CodexEdit {
  path: string
  contents: string
}

export interface CodexWorker {
  propose(input: {
    task: string
    signal: AbortSignal | undefined
  }): Promise<
    | { ok: true; edits: CodexEdit[] }
    | { ok: false; code: ErrorCode; explanation: string }
  >
}

/** No model SDK and no Codex CLI. A connected worker is injected at the boundary. */
export function disconnectedCodex(): CodexWorker {
  return {
    async propose() {
      return {
        ok: false,
        code: 'E_UNSUPPORTED',
        explanation: 'no Codex worker is connected and this build does not call a model API',
      }
    },
  }
}

interface Planned {
  path: string
  relative: string
  previous: Buffer | null
  next: Buffer
  mode: number | null
  existed: boolean
  beforeHash: string | null
  afterHash: string
}

async function restoreFiles(files: readonly JournalFile[], roots: readonly string[]): Promise<void> {
  for (const file of [...files].reverse()) {
    const target = await resolveInside(roots, file.path)
    if (!file.existed) {
      await rm(target, { force: true })
      continue
    }
    if (file.backup === null) throw new Error('undo-missing')
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, Buffer.from(file.backup, 'base64'), { mode: file.mode ?? 0o644 })
  }
}

async function undo(args: CodexExecArgs, ctx: ToolContext, logger: Logger | undefined): Promise<ToolResultBody> {
  if (!args.undo_handle || !args.journal_dir) return failed(ctx.dryRun, 'E_DENIED', 'undo requires a journal directory')
  let journal: Journal
  try {
    journal = await loadJournal(args.journal_dir, args.undo_handle, args.roots)
  } catch {
    return failed(ctx.dryRun, 'E_DENIED', 'undo data is not valid')
  }
  if (journal.kind !== 'codex') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
  if (journal.consumed) return failed(ctx.dryRun, 'E_DENIED', 'undo was already applied')
  const before = { files: journal.files.length }
  if (ctx.dryRun) return preview(before, { restored: journal.files.length })
  try {
    await restoreFiles(journal.files, args.roots)
    await markConsumed(args.journal_dir, journal, args.roots)
  } catch {
    return failed(false, 'E_UNSUPPORTED', 'undo could not restore the file')
  }
  const result = applied(before, { restored: journal.files.length }, journal.id)
  note(logger, 'codex.exec', { code: 'ok', dry_run: false, files: journal.files.length })
  return remember('dev.codex.exec', false, ctx.idempotencyKey, args, result)
}

function view(files: readonly Planned[], which: 'before' | 'after'): { files: { path: string; sha256: string | null; existed?: boolean }[] } {
  return {
    files: files.map((file) => ({
      path: file.relative,
      sha256: which === 'before' ? file.beforeHash : file.afterHash,
      ...(which === 'before' ? { existed: file.existed } : {}),
    })),
  }
}

export async function executeCodex(
  args: CodexExecArgs,
  ctx: ToolContext,
  worker: CodexWorker = disconnectedCodex(),
  logger?: Logger,
): Promise<ToolResultBody> {
  const cached = recall('dev.codex.exec', ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.status !== 'miss') return cached.result
  const missingKey = requireLiveKey(ctx.dryRun, ctx.idempotencyKey)
  if (missingKey) return missingKey
  if (args.undo_handle) return undo(args, ctx, logger)
  if (!args.task) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'task is required')
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the call was aborted')

  let granted: string
  try {
    granted = await resolveInside(args.roots, args.worktree)
    const info = await stat(granted)
    if (!info.isDirectory()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the project path is not a directory')
    if (args.journal_dir) {
      await resolveInside(args.roots, args.journal_dir)
    }
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return failed(ctx.dryRun, mapped.code, mapped.explanation)
    throw error
  }

  const worktree = await gitWorktreeRoot(granted, args.roots, ctx.signal)
  if (!worktree.ok) {
    const result = failed(ctx.dryRun, worktree.code, worktree.explanation)
    note(logger, 'codex.exec', { code: worktree.code, dry_run: ctx.dryRun })
    return remember('dev.codex.exec', ctx.dryRun, ctx.idempotencyKey, args, result)
  }

  const proposed = await worker.propose({ task: args.task, signal: ctx.signal })
  if (!proposed.ok) {
    const result = failed(ctx.dryRun, proposed.code, proposed.explanation)
    note(logger, 'codex.exec', { code: proposed.code, dry_run: ctx.dryRun })
    return remember('dev.codex.exec', ctx.dryRun, ctx.idempotencyKey, args, result)
  }
  if (proposed.edits.length === 0) {
    const result = unchanged(ctx.dryRun, { files: [] }, 'the worker returned no edits')
    note(logger, 'codex.exec', { code: 'ok', dry_run: ctx.dryRun, files: 0 })
    return remember('dev.codex.exec', ctx.dryRun, ctx.idempotencyKey, args, result)
  }
  if (proposed.edits.length > MAX_EDITS) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'too many edits')

  const planned: Planned[] = []
  const seen = new Set<string>()
  for (const edit of proposed.edits) {
    const next = Buffer.from(edit.contents, 'utf8')
    if (next.length > MAX_BYTES) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an edit is too large')
    let target: string
    try {
      target = await resolveRelativeInside(worktree.root, edit.path)
    } catch (error) {
      const mapped = mapErrno(error)
      const result = failed(ctx.dryRun, mapped?.code ?? 'E_DENIED', 'an edit is outside the git worktree')
      note(logger, 'codex.exec', { code: result.error?.code ?? 'E_DENIED', dry_run: ctx.dryRun })
      return remember('dev.codex.exec', ctx.dryRun, ctx.idempotencyKey, args, result)
    }
    if (seen.has(target)) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'an edit was repeated')
    seen.add(target)
    let existed = false
    let previous: Buffer | null = null
    let mode: number | null = null
    try {
      const info = await stat(target)
      if (!info.isFile()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a match is not a regular file')
      if (info.size > MAX_BYTES) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a matched file is too large')
      existed = true
      mode = info.mode
      previous = await readFile(target)
    } catch (error) {
      const mapped = mapErrno(error)
      if (mapped?.code !== 'E_UNSUPPORTED') {
        if (mapped) return failed(ctx.dryRun, mapped.code, mapped.explanation)
        throw error
      }
    }
    planned.push({
      path: target,
      relative: relativeTo(worktree.root, target),
      previous,
      next,
      mode,
      existed,
      beforeHash: previous ? sha256(previous) : null,
      afterHash: sha256(next),
    })
  }

  const before = view(planned, 'before')
  const after = view(planned, 'after')
  if (ctx.dryRun) {
    const result = preview(before, after)
    note(logger, 'codex.exec', { code: 'ok', dry_run: true, files: planned.length })
    return remember('dev.codex.exec', true, ctx.idempotencyKey, args, result)
  }
  if (!args.journal_dir) return failed(false, 'E_DENIED', 'undo requires a journal directory')
  const handle = newHandle()
  const journal: Journal = {
    id: handle,
    kind: 'codex',
    consumed: false,
    files: planned.map((file) => ({
      path: file.path,
      existed: file.existed,
      mode: file.mode,
      backup: file.previous ? file.previous.toString('base64') : null,
    })),
  }
  const written: Planned[] = []
  try {
    await saveJournal(args.journal_dir, journal, args.roots)
    for (const file of planned) {
      await mkdir(path.dirname(file.path), { recursive: true })
      const temp = `${file.path}.omnis-tmp`
      await writeFile(temp, file.next, { mode: file.mode ?? 0o644 })
      await rename(temp, file.path)
      if (file.mode !== null) await chmod(file.path, file.mode)
      written.push(file)
    }
  } catch {
    for (const file of written) {
      if (file.previous) await writeFile(file.path, file.previous).catch(() => undefined)
      else await rm(file.path, { force: true }).catch(() => undefined)
    }
    return failed(false, 'E_UNSUPPORTED', 'the replace was rolled back', before)
  }
  const result = applied(before, after, handle)
  note(logger, 'codex.exec', { code: 'ok', dry_run: false, files: planned.length })
  return remember('dev.codex.exec', false, ctx.idempotencyKey, args, result)
}

export function createCodexExec(worker: CodexWorker = disconnectedCodex(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: codexExecCapability.id,
    description: 'Apply a Codex worker edit set only inside a git worktree. This build does not call a model API.',
    tier: codexExecCapability.tier,
    rungs: codexExecCapability.rungs,
    dry_run: codexExecCapability.dry_run,
    idempotency_key: codexExecCapability.idempotency_key ?? 'dev.codex.exec',
    tier_escalation: codexExecCapability.tier_escalation,
    // T-025: the published schema has no roots; the run adds the harness grant's.
    args: grantRootedArgs({
      parse(input: unknown): CodexExecArgs {
        return CodexExecArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return jsonSchema(
          {
            worktree: { type: 'string' },
            roots: { type: 'array', items: { type: 'string' }, minItems: 1 },
            task: { type: 'string' },
            journal_dir: { type: 'string' },
            undo_handle: { type: 'string' },
          },
          ['worktree', 'roots'],
        )
      },
    }),
    async run(args, ctx) {
      return executeCodex(CodexExecArgsSchema.parse(withGrantRoots(args, ctx.grant)), ctx, worker, logger)
    },
  })
}

export const codexExec = createCodexExec()
