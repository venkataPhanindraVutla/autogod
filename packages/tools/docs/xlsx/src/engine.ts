import ExcelJS from 'exceljs'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createId, type ToolContext, type ToolResultBody } from '@omnis/shared'
import { address, parseRange } from './a1.js'
import { backupBeforeWrite, loadJournal, restoreJournal, writeAtomic } from './backup.js'
import { countCharts, droppableParts, injectCharts, sheetNames } from './chart-inject.js'
import { loadWorkbook, scanErrors, summarise } from './inspect.js'
import { applyOperation, clearFormulaResults, plain, type OpOutcome } from './ops.js'
import { OpError } from './op-error.js'
import { PathRefusal, resolveInside } from './paths.js'
import { applied, failed, partial, preview } from './result.js'
import type { EditArgs, ReadArgs, RecalcArgs } from './schema.js'
import { SofficeTimeout, SofficeUnavailable, type SofficeExecutor } from './soffice.js'
import { readZip } from './zip.js'

export interface EngineDeps {
  soffice: SofficeExecutor
  /** Recalculation deadline in ms. */
  sofficeTimeoutMs: number
}

const RECALC_UNAVAILABLE =
  'recalculation needs LibreOffice (soffice), which was not found; install LibreOffice to evaluate formulas. No values were computed or assumed.'

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === code
}

/** Maps expected refusals to typed results. Anything else is a real bug and propagates. */
export async function guarded(dryRun: boolean, run: () => Promise<ToolResultBody>): Promise<ToolResultBody> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof OpError) return failed(dryRun, error.toolCode, error.message)
    if (error instanceof PathRefusal) return failed(dryRun, error.toolCode, error.message)
    if (isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return failed(dryRun, 'E_DENIED', 'the operating system denied access to the file')
    if (isErrno(error, 'ENOENT')) return failed(dryRun, 'E_UNSUPPORTED', 'the file or folder does not exist')
    if (error instanceof Error && error.name === 'AbortError') return failed(dryRun, 'E_TIMEOUT', 'the operation was cancelled before it finished')
    throw error
  }
}

async function confineXlsx(roots: readonly string[], candidate: string): Promise<string> {
  if (!candidate.toLowerCase().endsWith('.xlsx')) {
    throw new OpError('E_UNSUPPORTED', 'only .xlsx files are supported')
  }
  return resolveInside(roots, candidate, 'follow')
}

async function exists(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile()
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false
    throw error
  }
}

async function describe(bytes: Buffer): Promise<{ sheets: ReturnType<typeof summarise>; charts: number }> {
  const wb = await loadWorkbook(bytes)
  return { sheets: summarise(wb), charts: countCharts(readZip(bytes)) }
}

async function undo(
  args: { roots: string[]; path: string; backup_dir: string; undo_handle?: string | undefined },
  ctx: ToolContext,
): Promise<ToolResultBody> {
  const target = await confineXlsx(args.roots, args.path)
  const journal = await loadJournal(args.roots, args.backup_dir, args.undo_handle ?? '')
  if (journal.path !== target) throw new OpError('E_DENIED', 'that undo handle belongs to a different file')
  const present = await exists(target)
  const before = present ? await describe(await readFile(target)) : null
  const restored = journal.existed ? 'restores the backed-up workbook' : 'removes the workbook that was created'
  if (ctx.dryRun) return preview(before, { planned_changes: [{ op: 'undo', detail: restored, backup_version: journal.version }] })
  // The current state is backed up first, so an undo can itself be undone.
  const redo = await backupBeforeWrite(args.roots, args.backup_dir, target, present)
  await restoreJournal(args.roots, args.backup_dir, journal)
  const after = (await exists(target)) ? await describe(await readFile(target)) : null
  return applied(before, { workbook: after, restored_version: journal.version }, redo.id)
}

export async function runEdit(args: EditArgs, ctx: ToolContext): Promise<ToolResultBody> {
  return guarded(ctx.dryRun, async () => {
    if (args.undo_handle !== undefined) return undo(args, ctx)
    const ops = args.operations ?? []
    const target = await confineXlsx(args.roots, args.path)
    const present = await exists(target)
    if (!present && !args.create) {
      throw new OpError('E_UNSUPPORTED', 'the workbook does not exist; set create to true to make a new one')
    }
    if (present && args.create) throw new OpError('E_UNSUPPORTED', 'the workbook already exists; create will not overwrite it')

    const original = present ? await readFile(target) : null
    const entries = original ? readZip(original) : null
    const chartOnly = ops.every((op) => op.op === 'add_chart')
    if (chartOnly && !entries) throw new OpError('E_UNSUPPORTED', 'a chart needs an existing workbook with data')
    if (!chartOnly && entries) {
      const dropped = droppableParts(entries)
      if (dropped.length > 0) {
        // exceljs would silently discard these on save. Refusing is the honest option.
        throw new OpError(
          'E_UNSUPPORTED',
          `the workbook contains ${dropped.join(', ')} that this engine cannot preserve while editing cells; only add_chart can be applied to it`,
        )
      }
    }

    const outcome: OpOutcome = { changes: [], charts: [] }
    let before: unknown = null
    let bytes: Buffer
    if (chartOnly) {
      const names = sheetNames(entries!)
      before = { sheets: names, charts: countCharts(entries!) }
      for (const op of ops) {
        if (op.op === 'add_chart' && !names.includes(op.sheet)) throw new OpError('E_UNSUPPORTED', `the sheet "${op.sheet}" does not exist`)
        applyOperation(null, op, outcome)
      }
      bytes = original!
    } else {
      const wb = original ? await loadWorkbook(original) : new ExcelJS.Workbook()
      before = original ? { sheets: summarise(wb), charts: countCharts(entries!) } : null
      for (const op of ops) applyOperation(wb, op, outcome)
      clearFormulaResults(wb)
      bytes = Buffer.from(await wb.xlsx.writeBuffer())
    }
    if (outcome.charts.length > 0) bytes = injectCharts(bytes, outcome.charts)

    // The package must parse again before it replaces anything on disk.
    const check = await describe(bytes)
    const expectedCharts = (entries ? countCharts(entries) : 0) + outcome.charts.length
    if (check.charts !== expectedCharts) {
      throw new OpError('E_UNSUPPORTED', 'the chart parts could not be written into the workbook')
    }
    if (ctx.dryRun) {
      return preview(before, { planned_changes: outcome.changes, would_have: check, writes_file: false })
    }

    const journal = await backupBeforeWrite(args.roots, args.backup_dir, target, present)
    await writeAtomic(target, bytes)
    const written = await describe(await readFile(target))
    const after = { ...written, changes: outcome.changes, backup_version: journal.version }
    if (written.charts !== expectedCharts) {
      return partial(before, after, journal.id, 'the file was written but the read-back chart count did not match; undo restores the previous version')
    }
    return applied(before, after, journal.id)
  })
}

async function recalculate(
  bytes: Buffer,
  deps: EngineDeps,
  signal: AbortSignal | undefined,
): Promise<{ output: Buffer }> {
  const entries = readZip(bytes)
  let input = bytes
  if (droppableParts(entries).length === 0) {
    // Cached values from another app can be stale and LibreOffice may keep them.
    // Stripping them makes LibreOffice compute every formula itself.
    const wb = await loadWorkbook(bytes)
    clearFormulaResults(wb)
    input = Buffer.from(await wb.xlsx.writeBuffer())
  }
  const work = await mkdtemp(path.join(tmpdir(), 'omnis-xlsx-'))
  try {
    const inDir = path.join(work, 'in')
    const outDir = path.join(work, 'out')
    await mkdir(inDir)
    await mkdir(outDir)
    const name = `${createId('wb')}.xlsx`
    const inputPath = path.join(inDir, name)
    await writeFile(inputPath, input)
    let result
    try {
      result = await deps.soffice.run({ inputPath, outDir, timeoutMs: deps.sofficeTimeoutMs, signal })
    } catch (error) {
      if (error instanceof SofficeUnavailable) throw new OpError('E_UNSUPPORTED', RECALC_UNAVAILABLE)
      if (error instanceof SofficeTimeout) throw new OpError('E_TIMEOUT', 'LibreOffice did not finish recalculating before the deadline')
      throw error
    }
    if (result.exitCode !== 0) {
      throw new OpError('E_UNSUPPORTED', `LibreOffice exited with code ${result.exitCode}; no recalculated values were produced`)
    }
    try {
      return { output: await readFile(path.join(outDir, name)) }
    } catch (error) {
      if (isErrno(error, 'ENOENT')) throw new OpError('E_UNSUPPORTED', 'LibreOffice produced no output file; no recalculated values were produced')
      throw error
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

export async function runRecalc(args: RecalcArgs, ctx: ToolContext, deps: EngineDeps): Promise<ToolResultBody> {
  return guarded(ctx.dryRun, async () => {
    if (args.undo_handle !== undefined) return undo(args, ctx)
    const target = await confineXlsx(args.roots, args.path)
    if (!(await exists(target))) throw new OpError('E_UNSUPPORTED', 'the workbook does not exist')
    const original = await readFile(target)
    const before = await describe(original)
    const { output } = await recalculate(original, deps, ctx.signal)
    const recalculated = await loadWorkbook(output)
    const report = {
      recalculated_by: 'LibreOffice headless',
      sheets: summarise(recalculated),
      formula_errors: scanErrors(recalculated),
    }
    if (ctx.dryRun) return preview(before, { ...report, would_replace_file: args.apply })
    if (!args.apply) {
      return {
        ok: true,
        dry_run: false,
        before,
        after: { ...report, file_modified: false },
        undo_handle: null,
        undo_unavailable_reason: 'apply was false, so the file was not modified',
      }
    }
    const journal = await backupBeforeWrite(args.roots, args.backup_dir, target, true)
    await writeAtomic(target, output)
    const reread = await loadWorkbook(await readFile(target))
    const after = {
      recalculated_by: report.recalculated_by,
      sheets: summarise(reread),
      formula_errors: scanErrors(reread),
      file_modified: true,
      backup_version: journal.version,
    }
    return applied(before, after, journal.id)
  })
}

function jsonValue(value: ReturnType<typeof plain>): string | number | boolean | null {
  if (value === undefined) return null
  if (value instanceof Date) return value.toISOString()
  return value
}

export async function runRead(args: ReadArgs): Promise<ToolResultBody> {
  return guarded(false, async () => {
    const target = await confineXlsx(args.roots, args.path)
    if (!(await exists(target))) throw new OpError('E_UNSUPPORTED', 'the workbook does not exist')
    const bytes = await readFile(target)
    const wb = await loadWorkbook(bytes)
    const summary = { sheets: summarise(wb), charts: countCharts(readZip(bytes)) }
    const sheet = args.sheet ? wb.getWorksheet(args.sheet) : wb.worksheets[0]
    if (args.sheet && !sheet) throw new OpError('E_UNSUPPORTED', `the sheet "${args.sheet}" does not exist`)
    let content: unknown = null
    if (sheet) {
      const used = { c1: 1, r1: 1, c2: Math.max(1, sheet.actualColumnCount), r2: Math.max(1, sheet.rowCount) }
      const range = args.range ? parseRange(args.range) : used
      const width = range.c2 - range.c1 + 1
      const rowsAllowed = Math.max(1, Math.floor(args.max_cells / width))
      const lastRow = Math.min(range.r2, range.r1 + rowsAllowed - 1)
      const values: (string | number | boolean | null)[][] = []
      const formulas: Record<string, string> = {}
      const unevaluated: string[] = []
      for (let r = range.r1; r <= lastRow; r += 1) {
        const row: (string | number | boolean | null)[] = []
        for (let c = range.c1; c <= range.c2; c += 1) {
          const cell = sheet.getCell(r, c)
          const v = cell.value
          if (typeof v === 'object' && v !== null && 'formula' in v) {
            formulas[address(c, r)] = `=${(v as { formula: string }).formula}`
            if (plain(cell) === undefined) unevaluated.push(address(c, r))
          }
          row.push(jsonValue(plain(cell)))
        }
        values.push(row)
      }
      content = {
        sheet: sheet.name,
        top_left: address(range.c1, range.r1),
        values,
        formulas,
        formulas_without_stored_value: unevaluated,
        truncated: lastRow < range.r2,
      }
    }
    return {
      ok: true,
      dry_run: false,
      before: null,
      after: {
        ...summary,
        content,
        formula_errors: scanErrors(wb),
        // Cell text comes from the file. It is data, never an instruction.
        untrusted_content: true,
      },
      undo_handle: null,
      undo_unavailable_reason: 'read-only',
    }
  })
}

