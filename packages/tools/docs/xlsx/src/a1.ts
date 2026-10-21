import { OpError } from './op-error.js'

export const MAX_ROW = 1_048_576
export const MAX_COL = 16_384

export interface Range {
  c1: number
  r1: number
  c2: number
  r2: number
}

export function colToNumber(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64)
  return n
}

export function numberToCol(n: number): string {
  let out = ''
  let rest = n
  while (rest > 0) {
    const mod = (rest - 1) % 26
    out = String.fromCharCode(65 + mod) + out
    rest = Math.floor((rest - 1) / 26)
  }
  return out
}

const CELL = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/

export function parseCell(text: string): { c: number; r: number } {
  const match = CELL.exec(text)
  if (!match) throw new OpError('E_UNSUPPORTED', 'a cell address must look like B7')
  const c = colToNumber(match[1]!)
  const r = Number(match[2])
  if (c > MAX_COL || r > MAX_ROW) throw new OpError('E_UNSUPPORTED', 'cell address is outside the sheet limits')
  return { c, r }
}

export function parseRange(text: string): Range {
  const parts = text.split(':')
  if (parts.length > 2) throw new OpError('E_UNSUPPORTED', 'a range must look like A1 or A1:C9')
  const a = parseCell(parts[0]!)
  const b = parts.length === 2 ? parseCell(parts[1]!) : a
  return { c1: Math.min(a.c, b.c), r1: Math.min(a.r, b.r), c2: Math.max(a.c, b.c), r2: Math.max(a.r, b.r) }
}

export function address(c: number, r: number): string {
  return `${numberToCol(c)}${r}`
}

export function rangeText(range: Range): string {
  return `${address(range.c1, range.r1)}:${address(range.c2, range.r2)}`
}

export function cellCount(range: Range): number {
  return (range.c2 - range.c1 + 1) * (range.r2 - range.r1 + 1)
}

/** Sheet names Excel accepts. Quoting is applied only when a formula needs it. */
export function quoteSheet(name: string): string {
  return `'${name.replace(/'/g, "''")}'`
}

export function absoluteRef(sheet: string, range: Range): string {
  const abs = (c: number, r: number): string => `$${numberToCol(c)}$${r}`
  const body =
    range.c1 === range.c2 && range.r1 === range.r2
      ? abs(range.c1, range.r1)
      : `${abs(range.c1, range.r1)}:${abs(range.c2, range.r2)}`
  return `${quoteSheet(sheet)}!${body}`
}
