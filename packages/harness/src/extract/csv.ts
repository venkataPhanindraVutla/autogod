/**
 * CSV writer with a formula-injection guard. A string cell that a
 * spreadsheet would read as a formula (starts with = + - @, or a tab or
 * carriage return) is prefixed with an apostrophe. Numbers are written as
 * numbers, so -5 stays -5.
 */
const FORMULA = /^[=+\-@\t\r]/

export function csvCell(value: unknown): string {
  let text: string
  if (value === null || value === undefined) text = ''
  else if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  else if (typeof value === 'string') text = value
  else text = JSON.stringify(value)
  if (FORMULA.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

export function toCsv(rows: ReadonlyArray<Record<string, unknown>>, columns?: readonly string[]): string {
  const keys = columns ?? [...new Set(rows.flatMap((row) => Object.keys(row)))]
  const lines = [keys.map(csvCell).join(',')]
  for (const row of rows) lines.push(keys.map((key) => csvCell(row[key])).join(','))
  return `${lines.join('\r\n')}\r\n`
}
