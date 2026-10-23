import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ErrorCode, Logger, ToolContext, ToolDefinition, ToolResultBody } from './deps.js'
import { defineTool, grantRootedArgs, withGrantRoots } from './deps.js'
import { RefactorArgsSchema, jsonSchema, refactorCapability, type RefactorArgs } from './capabilities.js'
import { loadJournal, markConsumed, newHandle, saveJournal, type Journal, type JournalFile } from './journal.js'
import { recall, remember, requireLiveKey } from './idempotency.js'
import { note } from './log.js'
import { contained, mapErrno, relativeTo, resolveInside } from './paths.js'
import { applyByteEdits, sha256, symbolAt, type EditKind, type RangeEdit } from './refactor-apply.js'
import { astGrepArgs, parseAstGrep } from './ast-grep.js'
import { spawn } from 'node:child_process'
import { applied, failed, preview, unchanged } from './result.js'

const MAX_BYTES = 1_000_000

export interface RenameRequest {
  root: string
  relativeFile: string
  line: number
  character: number
  oldName: string
  newName: string
  language: string
  text: string
  signal: AbortSignal | undefined
}

export interface RenameEngine {
  readonly kind: 'lsp' | 'ast-grep'
  rename(
    input: RenameRequest,
  ): Promise<{ ok: true; edits: RangeEdit[] } | { ok: false; code: ErrorCode; explanation: string }>
}

export interface ProcessRun {
  run(
    command: string,
    args: string[],
    cwd: string,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true; stdout: string } | { ok: false; missing: boolean }>
}

export function spawnProcess(): ProcessRun {
  return {
    run(command, args, cwd, signal) {
      return new Promise((resolve) => {
        const child = spawn(command, args, { cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
        let stdout = ''
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000)
        signal?.addEventListener('abort', () => child.kill('SIGKILL'), { once: true })
        child.stdout?.on('data', (chunk: Buffer) => {
          if (stdout.length < 8_000_000) stdout += chunk.toString('utf8')
        })
        child.on('error', (error: NodeJS.ErrnoException) => {
          clearTimeout(timer)
          resolve({ ok: false, missing: error.code === 'ENOENT' })
        })
        child.on('close', (status) => {
          clearTimeout(timer)
          if (status === 0) resolve({ ok: true, stdout })
          else resolve({ ok: false, missing: false })
        })
      })
    },
  }
}

/** Probes the ast-grep CLI. A missing binary is unsupported, not a text replace. */
export function createAstGrepEngine(runner: ProcessRun = spawnProcess()): RenameEngine {
  return {
    kind: 'ast-grep',
    async rename(input) {
      const commands = ['ast-grep', 'sg']
      let lastMissing = true
      for (const command of commands) {
        const ran = await runner.run(command, astGrepArgs(input.oldName, input.language), input.root, input.signal)
        if (!ran.ok) {
          lastMissing = ran.missing
          if (ran.missing) continue
          return { ok: false, code: 'E_UNSUPPORTED', explanation: 'refactor needs ast-grep or an LSP language server; text replace is not used' }
        }
        const matches = parseAstGrep(ran.stdout, input.oldName)
        return {
          ok: true,
          edits: matches.map((match) => ({
            path: path.isAbsolute(match.file) ? match.file : path.join(input.root, match.file),
            start: match.start,
            end: match.end,
            kind: match.kind && /identifier/i.test(match.kind) ? ('identifier' as EditKind) : undefined,
          })),
        }
      }
      return {
        ok: false,
        code: 'E_UNSUPPORTED',
        explanation: lastMissing
          ? 'refactor needs ast-grep or an LSP language server; text replace is not used'
          : 'refactor needs ast-grep or an LSP language server; text replace is not used',
      }
    },
  }
}

function kindOf(engine: RenameEngine): 'lsp' | 'ast-grep' | null {
  if (engine.kind === 'lsp' || engine.kind === 'ast-grep') return engine.kind
  return null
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

async function undo(args: RefactorArgs, ctx: ToolContext, logger: Logger | undefined): Promise<ToolResultBody> {
  if (!args.undo_handle || !args.journal_dir) return failed(ctx.dryRun, 'E_DENIED', 'undo requires a journal directory')
  let journal: Journal
  try {
    journal = await loadJournal(args.journal_dir, args.undo_handle, args.roots)
  } catch {
    return failed(ctx.dryRun, 'E_DENIED', 'undo data is not valid')
  }
  if (journal.kind !== 'refactor') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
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
  note(logger, 'refactor', { code: 'ok', dry_run: false, files: journal.files.length, engine: 'ast-grep' })
  return remember('dev.code.refactor', false, ctx.idempotencyKey, args, result)
}

export async function executeRefactor(
  args: RefactorArgs,
  ctx: ToolContext,
  engine: RenameEngine,
  logger?: Logger,
): Promise<ToolResultBody> {
  const cached = recall('dev.code.refactor', ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.status !== 'miss') return cached.result
  const missingKey = requireLiveKey(ctx.dryRun, ctx.idempotencyKey)
  if (missingKey) return missingKey
  if (args.undo_handle) return undo(args, ctx, logger)
  const engineKind = kindOf(engine)
  if (!engineKind) {
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'refactors use LSP or ast-grep, never text replace')
  }
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the call was aborted')

  let root: string
  let filePath: string
  try {
    root = await resolveInside(args.roots, args.root)
    const info = await stat(root)
    if (!info.isDirectory()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the project path is not a directory')
    filePath = await resolveInside([root], args.file)
    if (args.journal_dir) {
      const journal = await resolveInside(args.roots, args.journal_dir)
      if (contained(root, journal)) return failed(ctx.dryRun, 'E_DENIED', 'the journal directory must sit outside the tree being changed')
    }
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return failed(ctx.dryRun, mapped.code, mapped.explanation)
    throw error
  }

  const fileInfo = await stat(filePath)
  if (!fileInfo.isFile()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a match is not a regular file')
  if (fileInfo.size > MAX_BYTES) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a matched file is too large')
  const previous = await readFile(filePath)
  const text = previous.toString('utf8')
  const oldName = symbolAt(text, args.line, args.character)
  if (!oldName) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'no symbol at that position')
  if (oldName === args.new_name) {
    const same = { files: [{ path: relativeTo(root, filePath), sha256: sha256(previous) }] }
    const result = unchanged(ctx.dryRun, same, 'the name is unchanged')
    note(logger, 'refactor', { code: 'ok', dry_run: ctx.dryRun, files: 1, engine: engineKind })
    return remember('dev.code.refactor', ctx.dryRun, ctx.idempotencyKey, args, result)
  }

  const renamed = await engine.rename({
    root,
    relativeFile: relativeTo(root, filePath),
    line: args.line,
    character: args.character,
    oldName,
    newName: args.new_name,
    language: args.language,
    text,
    signal: ctx.signal,
  })
  if (!renamed.ok) {
    const result = failed(ctx.dryRun, renamed.code, renamed.explanation)
    note(logger, 'refactor', { code: renamed.code, dry_run: ctx.dryRun, engine: engineKind })
    return remember('dev.code.refactor', ctx.dryRun, ctx.idempotencyKey, args, result)
  }

  const loaded = new Map<string, { bytes: Buffer; mode: number }>()
  const confined: RangeEdit[] = []
  for (const edit of renamed.edits) {
    let resolved: string
    try {
      resolved = await resolveInside([root], edit.path)
    } catch {
      return failed(ctx.dryRun, 'E_DENIED', 'path is not inside a granted root')
    }
    if (!loaded.has(resolved)) {
      const info = await stat(resolved)
      if (info.size > MAX_BYTES) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a matched file is too large')
      loaded.set(resolved, { bytes: await readFile(resolved), mode: info.mode })
    }
    confined.push({ ...edit, path: resolved })
  }
  const appliedEdits = applyByteEdits(loaded, confined, oldName, args.new_name)
  if (!appliedEdits.ok) return failed(ctx.dryRun, 'E_UNSUPPORTED', appliedEdits.explanation)
  const before = {
    files: appliedEdits.files.map((file) => ({ path: relativeTo(root, file.path), sha256: sha256(file.previous) })),
  }
  const after = {
    files: appliedEdits.files.map((file) => ({ path: relativeTo(root, file.path), sha256: sha256(file.next) })),
    engine: engineKind,
  }
  if (ctx.dryRun) {
    const result = preview(before, after)
    note(logger, 'refactor', { code: 'ok', dry_run: true, files: appliedEdits.files.length, engine: engineKind })
    return remember('dev.code.refactor', true, ctx.idempotencyKey, args, result)
  }
  if (!args.journal_dir) return failed(false, 'E_DENIED', 'undo requires a journal directory')
  const handle = newHandle()
  const journal: Journal = {
    id: handle,
    kind: 'refactor',
    consumed: false,
    files: appliedEdits.files.map((file) => ({
      path: file.path,
      existed: true,
      mode: file.mode,
      backup: file.previous.toString('base64'),
    })),
  }
  try {
    await saveJournal(args.journal_dir, journal, args.roots)
    for (const file of appliedEdits.files) {
      const temp = `${file.path}.omnis-tmp`
      await writeFile(temp, file.next, { mode: file.mode })
      await rename(temp, file.path)
      await chmod(file.path, file.mode)
    }
  } catch {
    for (const file of appliedEdits.files) {
      await writeFile(file.path, file.previous, { mode: file.mode }).catch(() => undefined)
    }
    return failed(false, 'E_UNSUPPORTED', 'the replace was rolled back', before)
  }
  const result = applied(before, after, handle)
  note(logger, 'refactor', { code: 'ok', dry_run: false, files: appliedEdits.files.length, engine: engineKind })
  return remember('dev.code.refactor', false, ctx.idempotencyKey, args, result)
}

export function createRefactor(engine: RenameEngine = createAstGrepEngine(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: refactorCapability.id,
    description: 'Rename a symbol with ast-grep or an LSP language server. Text replace is not a refactor.',
    tier: refactorCapability.tier,
    rungs: refactorCapability.rungs,
    dry_run: refactorCapability.dry_run,
    idempotency_key: refactorCapability.idempotency_key ?? 'dev.code.refactor',
    tier_escalation: refactorCapability.tier_escalation,
    // T-025: the published schema has no roots; the run adds the harness grant's.
    args: grantRootedArgs({
      parse(input: unknown): RefactorArgs {
        return RefactorArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return jsonSchema(
          {
            root: { type: 'string' },
            roots: { type: 'array', items: { type: 'string' }, minItems: 1 },
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            character: { type: 'integer', minimum: 1 },
            new_name: { type: 'string' },
            language: { type: 'string' },
            journal_dir: { type: 'string' },
            undo_handle: { type: 'string' },
          },
          ['root', 'roots', 'file', 'line', 'character', 'new_name', 'language'],
        )
      },
    }),
    async run(args, ctx) {
      return executeRefactor(RefactorArgsSchema.parse(withGrantRoots(args, ctx.grant)), ctx, engine, logger)
    },
  })
}

export const devRefactor = createRefactor()
