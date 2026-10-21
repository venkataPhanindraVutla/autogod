import ExcelJS from 'exceljs'
import { address, cellCount, colToNumber, numberToCol, parseCell, parseRange, rangeText } from './a1.js'
import { anchorOf, chartXml } from './chart-xml.js'
import type { ChartPart } from './chart-inject.js'
import { normaliseFormula } from './formulas.js'
import { OpError } from './op-error.js'
import type { CellValue, Operation } from './schema.js'

export const PIVOT_LABEL = 'static summary, not a pivot table'
const MAX_STYLE_CELLS = 100_000
const MAX_WRITE_CELLS = 200_000

export interface Change {
  op: string
  sheet: string
  range?: string
  cells?: number
  detail: string
}

export interface OpOutcome {
  changes: Change[]
  charts: ChartPart[]
}

function sheetOf(wb: ExcelJS.Workbook, name: string): ExcelJS.Worksheet {
  const sheet = wb.getWorksheet(name)
  if (!sheet) throw new OpError('E_UNSUPPORTED', `the sheet "${name}" does not exist`)
  return sheet
}

function isFormula(cell: ExcelJS.Cell): boolean {
  return cell.type === ExcelJS.ValueType.Formula
}

function isEmpty(cell: ExcelJS.Cell): boolean {
  return cell.value === null || cell.value === undefined || cell.value === ''
}

function toDate(text: string): Date {
  const date = new Date(text)
  if (Number.isNaN(date.getTime())) throw new OpError('E_UNSUPPORTED', `"${text}" is not an ISO date`)
  return date
}

function toCellValue(value: CellValue): ExcelJS.CellValue {
  if (value !== null && typeof value === 'object') return toDate(value.date)
  return value
}

/** Cached value of a cell as a plain JS value, or undefined when none is stored. */
export function plain(cell: ExcelJS.Cell): string | number | boolean | Date | null | undefined {
  const v = cell.value
  if (v === null || v === undefined) return null
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v instanceof Date) return v
  if (typeof v === 'object') {
    if ('result' in v || 'formula' in v || 'sharedFormula' in v) {
      const result = (v as { result?: unknown }).result
      if (result === undefined || result === null) return undefined
      if (typeof result === 'string' || typeof result === 'number' || typeof result === 'boolean' || result instanceof Date) return result
      return undefined
    }
    if ('richText' in v) return v.richText.map((part) => part.text).join('')
    if ('text' in v && typeof v.text === 'string') return v.text
    if ('error' in v) return String(v.error)
  }
  return undefined
}

function writeRange(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'write_range' }>): Change {
  const sheet = sheetOf(wb, op.sheet)
  const start = parseCell(op.start)
  const width = Math.max(...op.values.map((row) => row.length))
  const total = op.values.reduce((sum, row) => sum + row.length, 0)
  if (total > MAX_WRITE_CELLS) throw new OpError('E_UNSUPPORTED', 'a single write is limited to 200000 cells')
  let overwritten = 0
  op.values.forEach((row, ri) => {
    row.forEach((value, ci) => {
      const cell = sheet.getCell(start.r + ri, start.c + ci)
      if (!isEmpty(cell)) overwritten += 1
      cell.value = toCellValue(value)
    })
  })
  const end = { c: start.c + width - 1, r: start.r + op.values.length - 1 }
  return {
    op: op.op,
    sheet: op.sheet,
    range: rangeText({ c1: start.c, r1: start.r, c2: end.c, r2: end.r }),
    cells: total,
    detail: `wrote ${total} typed cells, overwriting ${overwritten} non-empty cells`,
  }
}

function formatRange(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'format_range' }>): Change {
  const sheet = sheetOf(wb, op.sheet)
  const range = parseRange(op.range)
  if (cellCount(range) > MAX_STYLE_CELLS) throw new OpError('E_UNSUPPORTED', 'formatting is limited to 100000 cells per call')
  const applied: string[] = []
  const argb = (hex: string): string => `FF${hex.toUpperCase()}`
  for (let r = range.r1; r <= range.r2; r += 1) {
    for (let c = range.c1; c <= range.c2; c += 1) {
      const cell = sheet.getCell(r, c)
      if (op.bold !== undefined || op.italic !== undefined || op.font_color !== undefined) {
        cell.font = {
          ...cell.font,
          ...(op.bold !== undefined ? { bold: op.bold } : {}),
          ...(op.italic !== undefined ? { italic: op.italic } : {}),
          ...(op.font_color ? { color: { argb: argb(op.font_color) } } : {}),
        }
      }
      if (op.fill) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(op.fill) } }
      if (op.number_format) cell.numFmt = op.number_format
      if (op.horizontal || op.vertical || op.wrap_text !== undefined) {
        cell.alignment = {
          ...cell.alignment,
          ...(op.horizontal ? { horizontal: op.horizontal } : {}),
          ...(op.vertical ? { vertical: op.vertical } : {}),
          ...(op.wrap_text !== undefined ? { wrapText: op.wrap_text } : {}),
        }
      }
      if (op.border) {
        const side = { style: op.border.style, ...(op.border.color ? { color: { argb: argb(op.border.color) } } : {}) }
        const sides = op.border.sides ?? ['top', 'bottom', 'left', 'right']
        cell.border = { ...cell.border, ...Object.fromEntries(sides.map((s) => [s, side])) }
      }
    }
  }
  if (op.bold !== undefined || op.italic !== undefined || op.font_color) applied.push('font')
  if (op.fill) applied.push('fill')
  if (op.number_format) applied.push(`number format ${op.number_format}`)
  if (op.horizontal || op.vertical || op.wrap_text !== undefined) applied.push('alignment')
  if (op.border) applied.push('border')
  if (op.column_width !== undefined) {
    for (let c = range.c1; c <= range.c2; c += 1) sheet.getColumn(c).width = op.column_width
    applied.push(`column width ${op.column_width}`)
  }
  if (op.row_height !== undefined) {
    for (let r = range.r1; r <= range.r2; r += 1) sheet.getRow(r).height = op.row_height
    applied.push(`row height ${op.row_height}`)
  }
  if (applied.length === 0) throw new OpError('E_UNSUPPORTED', 'format_range names no formatting to apply')
  return { op: op.op, sheet: op.sheet, range: rangeText(range), cells: cellCount(range), detail: `applied ${applied.join(', ')}` }
}

function setFormula(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'set_formula' }>): Change {
  const sheet = sheetOf(wb, op.sheet)
  const written: string[] = []
  for (const item of op.formulas) {
    const formula = normaliseFormula(item.formula)
    const { c, r } = parseCell(item.cell)
    // No result is stored: exceljs cannot evaluate, and a guessed value would be a claim.
    sheet.getCell(r, c).value = { formula } as ExcelJS.CellFormulaValue
    written.push(address(c, r))
  }
  return {
    op: op.op,
    sheet: op.sheet,
    cells: written.length,
    detail: `set ${written.length} native formulas (${written.slice(0, 5).join(', ')}${written.length > 5 ? ', ...' : ''}); values are unknown until recalculation`,
  }
}

function compare(a: unknown, b: unknown): number {
  const rank = (v: unknown): number => (v === null || v === undefined ? 3 : typeof v === 'number' ? 0 : v instanceof Date ? 0 : typeof v === 'boolean' ? 2 : 1)
  const ra = rank(a)
  const rb = rank(b)
  if (ra !== rb) return ra - rb
  if (ra === 0) return Number(a instanceof Date ? a.getTime() : a) - Number(b instanceof Date ? b.getTime() : b)
  if (ra === 3) return 0
  return String(a).localeCompare(String(b))
}

function sortRange(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'sort' }>): Change {
  const sheet = sheetOf(wb, op.sheet)
  const range = parseRange(op.range)
  const by = colToNumber(op.by_column)
  if (by < range.c1 || by > range.c2) throw new OpError('E_UNSUPPORTED', 'the sort column is outside the range')
  const first = op.has_header ? range.r1 + 1 : range.r1
  if (cellCount(range) > MAX_STYLE_CELLS) throw new OpError('E_UNSUPPORTED', 'sorting is limited to 100000 cells per call')
  const rows: ExcelJS.CellValue[][] = []
  for (let r = first; r <= range.r2; r += 1) {
    const row: ExcelJS.CellValue[] = []
    for (let c = range.c1; c <= range.c2; c += 1) {
      const cell = sheet.getCell(r, c)
      // Moving a formula changes what its relative references point at.
      if (isFormula(cell) || cell.isMerged) {
        throw new OpError('E_UNSUPPORTED', `${address(c, r)} holds a formula or merged cell; sorting would change its meaning`)
      }
      row.push(cell.value)
    }
    rows.push(row)
  }
  const keyIndex = by - range.c1
  const sign = op.order === 'asc' ? 1 : -1
  const key = (row: ExcelJS.CellValue[]): unknown => plainOf(row[keyIndex])
  const indexed = rows.map((row, index) => ({ row, index }))
  indexed.sort((x, y) => {
    const kx = key(x.row)
    const ky = key(y.row)
    // Blanks stay last in both directions.
    if ((kx === null) !== (ky === null)) return kx === null ? 1 : -1
    return sign * compare(kx, ky) || x.index - y.index
  })
  indexed.forEach(({ row }, ri) => {
    row.forEach((value, ci) => {
      sheet.getCell(first + ri, range.c1 + ci).value = value
    })
  })
  return {
    op: op.op,
    sheet: op.sheet,
    range: rangeText(range),
    cells: rows.length * (range.c2 - range.c1 + 1),
    detail: `sorted ${rows.length} rows by column ${op.by_column.toUpperCase()} ${op.order}; values moved, cell styles stay in place`,
  }
}

function plainOf(value: ExcelJS.CellValue): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'object' && !(value instanceof Date)) {
    if ('richText' in value) return value.richText.map((p) => p.text).join('')
    if ('text' in value) return String((value as { text: unknown }).text)
    return null
  }
  return value
}

function matches(cellValue: unknown, comparison: string, wanted: string | number): boolean {
  if (comparison === 'contains') return String(cellValue ?? '').toLowerCase().includes(String(wanted).toLowerCase())
  if (cellValue === null) return comparison === 'ne'
  if (comparison === 'eq') return cellValue === wanted || String(cellValue) === String(wanted)
  if (comparison === 'ne') return !(cellValue === wanted || String(cellValue) === String(wanted))
  const a = typeof wanted === 'number' ? Number(cellValue) : String(cellValue)
  if (typeof a === 'number' && Number.isNaN(a)) return false
  const diff = typeof wanted === 'number' ? (a as number) - wanted : String(a).localeCompare(String(wanted))
  return comparison === 'gt' ? diff > 0 : comparison === 'gte' ? diff >= 0 : comparison === 'lt' ? diff < 0 : diff <= 0
}

function filterRange(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'filter' }>): Change {
  const sheet = sheetOf(wb, op.sheet)
  const range = parseRange(op.range)
  sheet.autoFilter = rangeText(range)
  let hidden = 0
  let visible = 0
  if (op.criteria && op.criteria.length > 0) {
    for (const criterion of op.criteria) {
      const col = colToNumber(criterion.column)
      if (col < range.c1 || col > range.c2) throw new OpError('E_UNSUPPORTED', 'a filter column is outside the range')
    }
    for (let r = range.r1 + 1; r <= range.r2; r += 1) {
      const keep = op.criteria.every((criterion) =>
        matches(plain(sheet.getCell(r, colToNumber(criterion.column))) ?? null, criterion.comparison, criterion.value),
      )
      sheet.getRow(r).hidden = !keep
      if (keep) visible += 1
      else hidden += 1
    }
  }
  return {
    op: op.op,
    sheet: op.sheet,
    range: rangeText(range),
    detail: op.criteria?.length
      ? `autofilter set; ${hidden} rows hidden, ${visible} rows visible (rows are hidden, not deleted)`
      : 'autofilter set on the header row',
  }
}

function pivotSummary(wb: ExcelJS.Workbook, op: Extract<Operation, { op: 'pivot_summary' }>): Change {
  const source = sheetOf(wb, op.sheet)
  const range = parseRange(op.source_range)
  const headers: string[] = []
  for (let c = range.c1; c <= range.c2; c += 1) headers.push(String(plain(source.getCell(range.r1, c)) ?? ''))
  const rowCol = headers.indexOf(op.row_field)
  const valCol = headers.indexOf(op.value_field)
  if (rowCol < 0 || valCol < 0) throw new OpError('E_UNSUPPORTED', 'row_field and value_field must match header cells of the source range')

  const groups = new Map<string, number[]>()
  let counted = 0
  for (let r = range.r1 + 1; r <= range.r2; r += 1) {
    const key = plain(source.getCell(r, range.c1 + rowCol))
    const raw = plain(source.getCell(r, range.c1 + valCol))
    if (key === undefined || raw === undefined) {
      throw new OpError('E_UNSUPPORTED', 'the source holds formulas without stored values; recalculate before summarising')
    }
    if (key === null) continue
    const label = key instanceof Date ? key.toISOString().slice(0, 10) : String(key)
    const bucket = groups.get(label) ?? []
    groups.set(label, bucket)
    if (op.aggregate === 'count') {
      if (raw !== null) bucket.push(1)
    } else if (raw === null) {
      continue
    } else if (typeof raw === 'number') {
      bucket.push(raw)
    } else {
      throw new OpError('E_UNSUPPORTED', `${address(range.c1 + valCol, r)} is not a number, so ${op.aggregate} cannot be computed`)
    }
    counted += 1
  }
  const reduce = (values: number[]): number | null => {
    if (op.aggregate === 'count') return values.length
    if (values.length === 0) return null
    if (op.aggregate === 'sum') return values.reduce((a, b) => a + b, 0)
    if (op.aggregate === 'average') return values.reduce((a, b) => a + b, 0) / values.length
    return op.aggregate === 'min' ? Math.min(...values) : Math.max(...values)
  }

  const target = wb.getWorksheet(op.target_sheet) ?? wb.addWorksheet(op.target_sheet)
  const at = parseCell(op.target_cell)
  const keys = [...groups.keys()].sort((a, b) => a.localeCompare(b))
  const withTotal = op.aggregate === 'sum' || op.aggregate === 'count'
  const height = 3 + keys.length + (withTotal ? 1 : 0)
  for (let r = at.r; r < at.r + height; r += 1) {
    for (let c = at.c; c <= at.c + 1; c += 1) {
      if (!isEmpty(target.getCell(r, c))) {
        throw new OpError('E_UNSUPPORTED', `${address(c, r)} on ${op.target_sheet} is not empty; choose another target_cell`)
      }
    }
  }
  const label = target.getCell(at.r, at.c)
  label.value = PIVOT_LABEL
  label.font = { bold: true, italic: true }
  target.getCell(at.r + 1, at.c).value = `computed once from ${op.sheet}!${rangeText(range)}; it does not update when the source changes`
  const head = at.r + 2
  target.getCell(head, at.c).value = op.row_field
  target.getCell(head, at.c + 1).value = `${op.aggregate} of ${op.value_field}`
  for (const c of [at.c, at.c + 1]) target.getCell(head, c).font = { bold: true }
  keys.forEach((key, i) => {
    target.getCell(head + 1 + i, at.c).value = key
    target.getCell(head + 1 + i, at.c + 1).value = reduce(groups.get(key)!)
  })
  if (withTotal) {
    const row = head + 1 + keys.length
    target.getCell(row, at.c).value = 'Total'
    target.getCell(row, at.c + 1).value = reduce([...groups.values()].flat())
    target.getCell(row, at.c).font = { bold: true }
    target.getCell(row, at.c + 1).font = { bold: true }
  }
  return {
    op: op.op,
    sheet: op.target_sheet,
    range: rangeText({ c1: at.c, r1: at.r, c2: at.c + 1, r2: at.r + height - 1 }),
    cells: height * 2,
    detail: `${PIVOT_LABEL}: ${keys.length} groups from ${counted} source rows; Excel pivot tables cannot be written by this engine`,
  }
}

function addChart(wb: ExcelJS.Workbook | null, op: Extract<Operation, { op: 'add_chart' }>, charts: ChartPart[]): Change {
  if (wb) sheetOf(wb, op.sheet)
  charts.push({ sheet: op.sheet, xml: chartXml(op), anchor: anchorOf(op) })
  const range = parseRange(op.data_range)
  return {
    op: op.op,
    sheet: op.sheet,
    range: rangeText(range),
    detail: `${op.chart_type} chart "${op.title}" with ${range.c2 - range.c1} series, legend ${op.legend}${op.x_axis_title ? ', x axis titled' : ''}${op.y_axis_title ? ', y axis titled' : ''}`,
  }
}

export function applyOperation(wb: ExcelJS.Workbook | null, op: Operation, out: OpOutcome): void {
  if (op.op === 'add_chart') {
    out.changes.push(addChart(wb, op, out.charts))
    return
  }
  if (!wb) throw new OpError('E_UNSUPPORTED', 'internal: workbook was not loaded')
  switch (op.op) {
    case 'create_sheet': {
      if (wb.getWorksheet(op.sheet)) throw new OpError('E_UNSUPPORTED', `the sheet "${op.sheet}" already exists`)
      wb.addWorksheet(op.sheet)
      out.changes.push({ op: op.op, sheet: op.sheet, detail: 'created an empty sheet' })
      return
    }
    case 'write_range':
      out.changes.push(writeRange(wb, op))
      return
    case 'format_range':
      out.changes.push(formatRange(wb, op))
      return
    case 'set_formula':
      out.changes.push(setFormula(wb, op))
      return
    case 'sort':
      out.changes.push(sortRange(wb, op))
      return
    case 'filter':
      out.changes.push(filterRange(wb, op))
      return
    case 'pivot_summary':
      out.changes.push(pivotSummary(wb, op))
      return
  }
}

/** Drops stored results so Excel and LibreOffice recompute instead of showing stale numbers. */
export function clearFormulaResults(wb: ExcelJS.Workbook): void {
  wb.eachSheet((sheet) => {
    sheet.eachRow((row) => {
      row.eachCell((cell) => {
        if (cell.type === ExcelJS.ValueType.Formula && cell.value && typeof cell.value === 'object' && 'formula' in cell.value) {
          cell.value = { formula: cell.value.formula } as ExcelJS.CellFormulaValue
        }
      })
    })
  })
}

export { numberToCol }
