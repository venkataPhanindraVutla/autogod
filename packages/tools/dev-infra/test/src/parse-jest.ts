import { capFailures, clip, safeFile, unchanged, type ParsedReport, type TestFailure } from './report.js'

const PENDING = new Set(['pending', 'skipped', 'todo', 'disabled'])

function lineOf(value: unknown): number | null {
  if (typeof value !== 'object' || value === null) return null
  const line = (value as { line?: unknown }).line
  return typeof line === 'number' && Number.isInteger(line) && line > 0 ? line : null
}

function expectation(message: string, label: 'Expected' | 'Received'): string | undefined {
  const match = new RegExp(`^${label}:\\s*(.*)$`, 'm').exec(message)
  const found = match?.[1]?.trim()
  if (!found) return undefined
  return unchanged(found)
}

/**
 * Jest `--json` / `--outputFile`. The runner's stdout is not a report
 * (ARCHITECTURE §7.7): triage comes from this object only.
 */
export function parseJestReport(text: string): ParsedReport | undefined {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const testResults = (value as { testResults?: unknown }).testResults
  if (!Array.isArray(testResults)) return undefined

  let passed = 0
  let failed = 0
  let pending = 0
  const failures: TestFailure[] = []

  for (const file of testResults) {
    if (typeof file !== 'object' || file === null) return undefined
    const record = file as { name?: unknown; assertionResults?: unknown }
    const fileName = typeof record.name === 'string' ? safeFile(record.name) : ''
    if (!Array.isArray(record.assertionResults)) continue
    for (const assertion of record.assertionResults) {
      if (typeof assertion !== 'object' || assertion === null) return undefined
      const row = assertion as {
        status?: unknown
        fullName?: unknown
        title?: unknown
        ancestorTitles?: unknown
        failureMessages?: unknown
        location?: unknown
      }
      if (typeof row.status !== 'string') return undefined
      const name =
        typeof row.fullName === 'string'
          ? row.fullName
          : typeof row.title === 'string'
            ? row.title
            : Array.isArray(row.ancestorTitles)
              ? row.ancestorTitles.filter((part) => typeof part === 'string').join(' ')
              : ''
      if (row.status === 'passed') {
        passed += 1
        continue
      }
      if (PENDING.has(row.status)) {
        pending += 1
        continue
      }
      if (row.status !== 'failed') continue
      failed += 1
      const messages = Array.isArray(row.failureMessages)
        ? row.failureMessages.filter((item) => typeof item === 'string')
        : []
      const message = clip(messages.join('\n'))
      const failure: TestFailure = {
        name: clip(name || 'failed'),
        file: fileName,
        line: lineOf(row.location),
        message,
      }
      const expected = expectation(messages.join('\n'), 'Expected')
      const actual = expectation(messages.join('\n'), 'Received')
      if (expected) failure.expected = expected
      if (actual) failure.actual = actual
      failures.push(failure)
    }
  }

  const capped = capFailures(failures)
  return { passed, failed, pending, failures: capped.failures, omitted: capped.omitted }
}
