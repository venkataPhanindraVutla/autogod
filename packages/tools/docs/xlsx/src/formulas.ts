import { OpError } from './op-error.js'

/**
 * Formulas come from a model that may have read an untrusted document. An
 * allowlist keeps out functions that reach the network, the shell or other
 * files (WEBSERVICE, HYPERLINK, INDIRECT, CALL, EXEC, DDE). References into
 * other workbooks are refused for the same reason.
 */
const ALLOWED = new Set([
  'SUM', 'SUMIF', 'SUMIFS', 'SUMPRODUCT', 'AVERAGE', 'AVERAGEIF', 'AVERAGEIFS', 'COUNT', 'COUNTA',
  'COUNTBLANK', 'COUNTIF', 'COUNTIFS', 'MIN', 'MAX', 'MEDIAN', 'ROUND', 'ROUNDUP', 'ROUNDDOWN', 'ABS',
  'MOD', 'POWER', 'SQRT', 'IF', 'IFS', 'IFERROR', 'IFNA', 'AND', 'OR', 'NOT', 'VLOOKUP', 'HLOOKUP',
  'XLOOKUP', 'INDEX', 'MATCH', 'CONCAT', 'CONCATENATE', 'LEFT', 'RIGHT', 'MID', 'LEN', 'UPPER', 'LOWER',
  'TRIM', 'TEXT', 'VALUE', 'DATE', 'YEAR', 'MONTH', 'DAY', 'ISNUMBER', 'ISBLANK', 'ISERROR',
])

/** Functions Excel stores with a prefix that LibreOffice also reads. */
const FUTURE = new Set(['XLOOKUP', 'IFS', 'CONCAT', 'IFNA'])

function withoutStrings(formula: string): string {
  return formula.replace(/"(?:[^"]|"")*"/g, '""')
}

export function normaliseFormula(raw: string): string {
  const formula = raw.startsWith('=') ? raw.slice(1) : raw
  if (formula.trim().length === 0) throw new OpError('E_UNSUPPORTED', 'a formula cannot be empty')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(formula)) {
    throw new OpError('E_UNSUPPORTED', 'a formula cannot contain control characters')
  }
  const code = withoutStrings(formula)
  if (code.includes('[')) {
    throw new OpError('E_UNSUPPORTED', 'formulas that reference other workbooks are not supported')
  }
  const used = new Set<string>()
  for (const match of code.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) {
    used.add(match[1]!.replace(/^_xlfn\./i, '').toUpperCase())
  }
  for (const name of used) {
    if (!ALLOWED.has(name)) {
      throw new OpError('E_UNSUPPORTED', `the function ${name} is not on the supported formula list`)
    }
  }
  let out = ''
  let last = 0
  for (const match of formula.matchAll(/"(?:[^"]|"")*"|(?<![A-Za-z0-9_.])(?:_xlfn\.)?([A-Za-z][A-Za-z0-9_.]*)(?=\s*\()/g)) {
    const name = match[1]
    if (name === undefined) continue
    const upper = name.toUpperCase()
    out += formula.slice(last, match.index)
    out += FUTURE.has(upper) ? `_xlfn.${upper}` : match[0].replace(/^_xlfn\./i, '')
    last = match.index + match[0].length
  }
  return out + formula.slice(last)
}
