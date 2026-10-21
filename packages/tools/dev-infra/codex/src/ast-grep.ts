export interface AstMatch {
  file: string
  start: number
  end: number
  text: string
  kind?: string
}

interface AstRange {
  byteOffset?: { start?: unknown; end?: unknown }
  start?: { line?: unknown; column?: unknown; byte?: unknown }
  end?: { line?: unknown; column?: unknown; byte?: unknown }
}

interface AstRow {
  text?: unknown
  file?: unknown
  kind?: unknown
  range?: AstRange
}

function byteOf(range: AstRange | undefined, side: 'start' | 'end'): number | null {
  const offset = range?.byteOffset
  const fromOffset = side === 'start' ? offset?.start : offset?.end
  if (typeof fromOffset === 'number') return fromOffset
  const point = side === 'start' ? range?.start : range?.end
  if (typeof point?.byte === 'number') return point.byte
  return null
}

/** Keeps structural matches. String and comment kinds are not symbols. */
export function parseAstGrep(stdout: string, identifier: string): AstMatch[] {
  const matches: AstMatch[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let row: AstRow
    try {
      row = JSON.parse(trimmed) as AstRow
    } catch {
      continue
    }
    if (typeof row.text !== 'string' || row.text !== identifier || typeof row.file !== 'string') continue
    const kind = typeof row.kind === 'string' ? row.kind : undefined
    if (kind && /string|comment/i.test(kind)) continue
    const start = byteOf(row.range, 'start')
    const end = byteOf(row.range, 'end')
    if (start === null || end === null || end < start) continue
    matches.push({ file: row.file, start, end, text: row.text, kind })
  }
  return matches
}

export function astGrepArgs(identifier: string, language: string): string[] {
  return ['run', '--pattern', identifier, '--lang', language, '--json=stream', '.']
}
