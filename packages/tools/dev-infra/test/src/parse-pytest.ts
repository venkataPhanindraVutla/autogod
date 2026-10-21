import { capFailures, clip, safeFile, type ParsedReport, type TestFailure } from './report.js'

function decode(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function attrs(source: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const match of source.matchAll(/([A-Za-z_][\w.-]*)\s*=\s*"([^"]*)"/g)) {
    const key = match[1]
    const value = match[2]
    if (key && value !== undefined) out[key] = decode(value)
  }
  return out
}

function integer(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return parsed > 0 ? parsed : null
}

/**
 * pytest `--junitxml`. A small testcase walker, not a general XML parser:
 * junit keeps failure text inside the testcase and does not nest cases.
 */
export function parsePytestReport(text: string): ParsedReport | undefined {
  if (!text.includes('<testsuite') && !text.includes('<testsuites')) return undefined
  const cases = [...text.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)]
  if (text.includes('<testcase') && cases.length === 0) return undefined

  let passed = 0
  let failed = 0
  let pending = 0
  const failures: TestFailure[] = []

  for (const found of cases) {
    const attributes = attrs(found[1] ?? '')
    const body = found[2] ?? ''
    if (!attributes.name) return undefined
    const name = attributes.classname ? `${attributes.classname}::${attributes.name}` : attributes.name
    const file = attributes.file ? safeFile(attributes.file) : ''
    const line = integer(attributes.line)
    const problems = [...body.matchAll(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g)]
    const skipped = /<skipped\b/.test(body)
    if (problems.length > 0) {
      failed += 1
      const message = problems
        .map((problem) => {
          const problemAttrs = attrs(problem[2] ?? '')
          return [problemAttrs.message, problem[3]?.trim() ?? ''].filter((part) => part.length > 0).join('\n')
        })
        .join('\n')
      failures.push({ name: clip(name), file, line, message: clip(message) })
      continue
    }
    if (skipped) {
      pending += 1
      continue
    }
    passed += 1
  }

  const capped = capFailures(failures)
  return { passed, failed, pending, failures: capped.failures, omitted: capped.omitted }
}
