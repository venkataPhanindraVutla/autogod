import { redact } from './deps.js'

export interface TestFailure {
  name: string
  file: string
  line: number | null
  message: string
  expected?: string
  actual?: string
}

export interface ParsedReport {
  passed: number
  failed: number
  pending: number
  failures: TestFailure[]
  omitted: number
}

const MAX_MESSAGE = 400
const MAX_FAILURES = 100

export function clip(value: string): string {
  const redacted = redact(value)
  const text = typeof redacted === 'string' ? redacted : 'failure'
  return text.length > MAX_MESSAGE ? `${text.slice(0, MAX_MESSAGE)}...` : text
}

/** Drop a field when redaction would change it, so a token is not echoed as "[redacted] expected". */
export function unchanged(value: string): string | undefined {
  const redacted = redact(value)
  if (typeof redacted !== 'string' || redacted !== value) return undefined
  if (value.length === 0 || value.length > 200) return undefined
  return value
}

export function safeFile(value: string): string {
  const redacted = redact(value)
  if (typeof redacted !== 'string' || redacted !== value) return '[redacted]'
  return value.length > 300 ? `${value.slice(0, 300)}...` : value
}

export function capFailures(failures: TestFailure[]): { failures: TestFailure[]; omitted: number } {
  if (failures.length <= MAX_FAILURES) return { failures, omitted: 0 }
  return { failures: failures.slice(0, MAX_FAILURES), omitted: failures.length - MAX_FAILURES }
}
