import { createHash } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Logger, ToolContext, ToolDefinition, ToolResultBody } from './deps.js'
import { defineTool, grantRootedArgs, withGrantRoots } from './deps.js'
import {
  SearchReplaceArgsSchema,
  jsonSchema,
  searchReplaceCapability,
  type SearchReplaceArgs,
} from './capabilities.js'
import { loadJournal, markConsumed, newHandle, saveJournal, type Journal, type JournalFile } from './journal.js'
import { recall, remember, requireLiveKey } from './idempotency.js'
import { note } from './log.js'
import { contained, mapErrno, relativeTo, resolveInside } from './paths.js'
import { applied, failed, preview, unchanged } from './result.js'
import { parseRipgrep, spawnRg, type RgRunner, type RgSpan } from './ripgrep.js'

const MAX_BYTES = 1_000_000
const MAX_FILES = 200

interface PlannedFile {
  path: string
  relative: string
  beforeHash: string
  afterHash: string
  matches: number
  next: Buffer
  existed: boolean
  mode: number | null
  previous: Buffer | null
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function applySpans(file: Buffer, spans: readonly { start: number; end: number }[], replacement: string): Buffer | null {
  const ordered = [...spans].sort((left, right) => left.start - right.start)
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index]!.start < ordered[index - 1]!.end) return null
  }
  const rep = Buffer.from(replacement, 'utf8')
  const parts: Buffer[] = []
  let cursor = 0
  for (const span of ordered) {
    if (span.start < cursor || span.end > file.length || span.start > span.end) return null
    parts.push(file.subarray(cursor, span.start), rep)
    cursor = span.end
  }
  parts.push(file.subarray(cursor))
  return Buffer.concat(parts)
}

async function planReplace(
  root: string,
  spans: readonly RgSpan[],
  replacement: string,
): Promise<{ ok: true; files: PlannedFile[] } | { ok: false; code: 'E_DENIED' | 'E_UNSUPPORTED'; explanation: string }> {
  const grouped = new Map<string, { start: number; end: number }[]>()
  for (const span of spans) {
    let resolved: string
    try {
      resolved = await resolveInside([root], span.path)
    } catch (error) {
      const mapped = mapErrno(error)
      if (mapped) return { ok: false, code: mapped.code === 'E_UNSUPPORTED' ? 'E_UNSUPPORTED' : 'E_DENIED', explanation: 'a match is outside the granted root' }
      throw error
    }
    if (!contained(root, resolved)) return { ok: false, code: 'E_DENIED', explanation: 'a match is outside the granted root' }
    const list = grouped.get(resolved)
    if (list) list.push({ start: span.start, end: span.end })
    else grouped.set(resolved, [{ start: span.start, end: span.end }])
  }
  if (grouped.size > MAX_FILES) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'too many files' }
  const files: PlannedFile[] = []
  for (const [filePath, ranges] of grouped) {
    const info = await stat(filePath)
    if (!info.isFile()) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'a match is not a regular file' }
    if (info.size > MAX_BYTES) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'a matched file is too large' }
    const previous = await readFile(filePath)
    const next = applySpans(previous, ranges, replacement)
    if (!next) return { ok: false, code: 'E_UNSUPPORTED', explanation: 'a match range is outside the file' }
    files.push({
      path: filePath,
      relative: relativeTo(root, filePath),
      beforeHash: sha256(previous),
      afterHash: sha256(next),
      matches: ranges.length,
      next,
      existed: true,
      mode: info.mode,
      previous,
    })
  }
  files.sort((left, right) => left.relative.localeCompare(right.relative))
  return { ok: true, files }
}

function summary(files: readonly PlannedFile[], which: 'before' | 'after'): { files: { path: string; sha256: string; matches: number }[] } {
  return {
    files: files.map((file) => ({
      path: file.relative,
      sha256: which === 'before' ? file.beforeHash : file.afterHash,
      matches: file.matches,
    })),
  }
}

async function writePlanned(files: readonly PlannedFile[]): Promise<void> {
  const written: PlannedFile[] = []
  try {
    for (const file of files) {
      const temp = `${file.path}.omnis-tmp`
      await writeFile(temp, file.next, { mode: file.mode ?? 0o644 })
      await rename(temp, file.path)
      if (file.mode !== null) await chmod(file.path, file.mode)
      written.push(file)
    }
  } catch (error) {
    for (const file of written) {
      if (file.previous) await writeFile(file.path, file.previous, { mode: file.mode ?? 0o644 })
    }
    throw error
  }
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

function journalFiles(files: readonly PlannedFile[]): JournalFile[] {
  return files.map((file) => ({
    path: file.path,
    existed: file.existed,
    mode: file.mode,
    backup: file.previous ? file.previous.toString('base64') : null,
  }))
}

async function undo(
  args: SearchReplaceArgs,
  ctx: ToolContext,
  logger: Logger | undefined,
): Promise<ToolResultBody> {
  if (!args.undo_handle || !args.journal_dir) {
    return failed(ctx.dryRun, 'E_DENIED', 'undo requires a journal directory')
  }
  let journal: Journal
  try {
    journal = await loadJournal(args.journal_dir, args.undo_handle, args.roots)
  } catch {
    return failed(ctx.dryRun, 'E_DENIED', 'undo data is not valid')
  }
  if (journal.kind !== 'search') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
  if (journal.consumed) return failed(ctx.dryRun, 'E_DENIED', 'undo was already applied')
  const before = { undo_handle: journal.id, files: journal.files.length }
  if (ctx.dryRun) return preview(before, { restored: journal.files.length })
  try {
    await restoreFiles(journal.files, args.roots)
    await markConsumed(args.journal_dir, journal, args.roots)
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return failed(false, mapped.code, mapped.explanation)
    return failed(false, 'E_UNSUPPORTED', 'undo could not restore the file')
  }
  const result = applied(before, { restored: journal.files.length }, journal.id)
  note(logger, 'search.replace', { code: 'ok', dry_run: false, files: journal.files.length })
  return remember('dev.search.replace', false, ctx.idempotencyKey, args, result)
}

export async function executeSearchReplace(
  args: SearchReplaceArgs,
  ctx: ToolContext,
  runner: RgRunner = spawnRg(),
  logger?: Logger,
): Promise<ToolResultBody> {
  const cached = recall('dev.search.replace', ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.status !== 'miss') return cached.result
  const missing = requireLiveKey(ctx.dryRun, ctx.idempotencyKey)
  if (missing) return missing
  if (args.undo_handle) return undo(args, ctx, logger)
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the call was aborted')
  const pattern = args.pattern
  const replacement = args.replacement
  if (!pattern || replacement === undefined) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'pattern is required')

  let root: string
  try {
    root = await resolveInside(args.roots, args.root)
    const info = await stat(root)
    if (!info.isDirectory()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the project path is not a directory')
    if (args.journal_dir) {
      const journal = await resolveInside(args.roots, args.journal_dir)
      if (contained(root, journal) || contained(journal, root)) {
        return failed(ctx.dryRun, 'E_DENIED', 'the journal directory must sit outside the tree being changed')
      }
    }
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return failed(ctx.dryRun, mapped.code, mapped.explanation)
    throw error
  }

  const searched = await runner.search({ cwd: root, pattern, signal: ctx.signal })
  if (!searched.ok) {
    const result = failed(ctx.dryRun, searched.code, searched.explanation)
    note(logger, 'search.replace', { code: searched.code, dry_run: ctx.dryRun })
    return remember('dev.search.replace', ctx.dryRun, ctx.idempotencyKey, args, result)
  }
  const spans = parseRipgrep(searched.stdout)
  if (spans.length === 0) {
    const result = unchanged(ctx.dryRun, { files: [] }, 'nothing changed')
    note(logger, 'search.replace', { code: 'ok', dry_run: ctx.dryRun, files: 0, matches: 0 })
    return remember('dev.search.replace', ctx.dryRun, ctx.idempotencyKey, args, result)
  }

  let planned: Awaited<ReturnType<typeof planReplace>>
  try {
    planned = await planReplace(root, spans, replacement)
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return failed(ctx.dryRun, mapped.code, mapped.explanation)
    throw error
  }
  if (!planned.ok) return failed(ctx.dryRun, planned.code, planned.explanation)
  const before = summary(planned.files, 'before')
  const after = summary(planned.files, 'after')
  if (ctx.dryRun) {
    const result = preview(before, after)
    note(logger, 'search.replace', {
      code: 'ok',
      dry_run: true,
      files: planned.files.length,
      matches: spans.length,
    })
    return remember('dev.search.replace', true, ctx.idempotencyKey, args, result)
  }
  if (!args.journal_dir) return failed(false, 'E_DENIED', 'undo requires a journal directory')
  const handle = newHandle()
  const journal: Journal = { id: handle, kind: 'search', consumed: false, files: journalFiles(planned.files) }
  try {
    await saveJournal(args.journal_dir, journal, args.roots)
    await writePlanned(planned.files)
  } catch (error) {
    const mapped = mapErrno(error)
    const result = failed(false, mapped?.code ?? 'E_UNSUPPORTED', mapped?.explanation ?? 'the replace was rolled back', before)
    note(logger, 'search.replace', { code: result.error?.code ?? 'E_UNSUPPORTED', dry_run: false })
    return remember('dev.search.replace', false, ctx.idempotencyKey, args, result)
  }
  const result = applied(before, after, handle)
  note(logger, 'search.replace', { code: 'ok', dry_run: false, files: planned.files.length, matches: spans.length })
  return remember('dev.search.replace', false, ctx.idempotencyKey, args, result)
}

export function createSearchReplace(runner: RgRunner = spawnRg(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: searchReplaceCapability.id,
    description: 'Preview and apply a ripgrep search and replace inside a granted root. Refactors do not use this tool.',
    tier: searchReplaceCapability.tier,
    rungs: searchReplaceCapability.rungs,
    dry_run: searchReplaceCapability.dry_run,
    idempotency_key: searchReplaceCapability.idempotency_key ?? 'dev.search.replace',
    tier_escalation: searchReplaceCapability.tier_escalation,
    // T-025: the published schema has no roots; the run adds the harness grant's.
    args: grantRootedArgs({
      parse(input: unknown): SearchReplaceArgs {
        return SearchReplaceArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return jsonSchema(
          {
            root: { type: 'string' },
            roots: { type: 'array', items: { type: 'string' }, minItems: 1 },
            pattern: { type: 'string' },
            replacement: { type: 'string' },
            journal_dir: { type: 'string' },
            undo_handle: { type: 'string' },
          },
          ['root', 'roots'],
        )
      },
    }),
    async run(args, ctx) {
      return executeSearchReplace(SearchReplaceArgsSchema.parse(withGrantRoots(args, ctx.grant)), ctx, runner, logger)
    },
  })
}

export const searchReplace = createSearchReplace()
