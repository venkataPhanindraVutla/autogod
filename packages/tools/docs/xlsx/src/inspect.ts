import ExcelJS from 'exceljs'
import { address } from './a1.js'
import { OpError } from './op-error.js'

export const FORMULA_ERRORS = ['#N/A', '#REF!', '#DIV/0!', '#VALUE!', '#NAME?', '#NULL!', '#NUM!'] as const

export interface FormulaError {
  sheet: string
  cell: string
  error: string
  formula?: string
}

export interface SheetSummary {
  name: string
  rows: number
  columns: number
  formula_cells: number
}

export async function loadWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer)
  } catch {
    throw new OpError('E_UNSUPPORTED', 'the file is not a readable xlsx workbook')
  }
  return wb
}

export function summarise(wb: ExcelJS.Workbook): SheetSummary[] {
  const out: SheetSummary[] = []
  wb.eachSheet((sheet) => {
    let formulas = 0
    sheet.eachRow((row) =>
      row.eachCell((cell) => {
        if (cell.type === ExcelJS.ValueType.Formula) formulas += 1
      }),
    )
    out.push({ name: sheet.name, rows: sheet.actualRowCount, columns: sheet.actualColumnCount, formula_cells: formulas })
  })
  return out
}

function errorOf(value: unknown): string | undefined {
  if (typeof value === 'object' && value !== null && 'error' in value) return String((value as { error: unknown }).error)
  return undefined
}

/** Reads stored values only. It never evaluates anything: a formula with no stored value is not an error. */
export function scanErrors(wb: ExcelJS.Workbook): FormulaError[] {
  const found: FormulaError[] = []
  wb.eachSheet((sheet) => {
    sheet.eachRow((row, r) =>
      row.eachCell((cell, c) => {
        const v = cell.value
        const direct = errorOf(v)
        if (direct) {
          found.push({ sheet: sheet.name, cell: address(c, r), error: direct })
          return
        }
        if (typeof v === 'object' && v !== null && 'formula' in v) {
          const result = (v as { result?: unknown }).result
          const viaResult = errorOf(result)
          const text = typeof result === 'string' && (FORMULA_ERRORS as readonly string[]).includes(result) ? result : viaResult
          if (text) found.push({ sheet: sheet.name, cell: address(c, r), error: text, formula: `=${(v as { formula: string }).formula}` })
        }
      }),
    )
  })
  return found
}
