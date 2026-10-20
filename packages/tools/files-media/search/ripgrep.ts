export interface ContentHit {
  path: string
  line: number
  text: string
}

/**
 * `-e` keeps a pattern that starts with `-` from being read as a flag.
 * `--` keeps file paths from being read as patterns. No shell is involved.
 * Flags match ripgrep's default: case-sensitive regex, not fixed-string.
 */
export function ripgrepArgs(content: string, files: readonly string[]): string[] {
  return ['-n', '--json', '-e', content, '--', ...files]
}

interface RgLine {
  type?: unknown
  data?: {
    path?: { text?: unknown }
    lines?: { text?: unknown }
    line_number?: unknown
  }
}

export function parseRipgrep(stdout: string): ContentHit[] {
  const hits: ContentHit[] = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    let parsed: RgLine
    try {
      parsed = JSON.parse(trimmed) as RgLine
    } catch {
      continue
    }
    if (parsed.type !== 'match') continue
    const filePath = parsed.data?.path?.text
    const text = parsed.data?.lines?.text
    const lineNumber = parsed.data?.line_number
    if (typeof filePath !== 'string' || typeof text !== 'string' || typeof lineNumber !== 'number') continue
    hits.push({ path: filePath, line: lineNumber, text: text.replace(/\s+$/g, '') })
  }
  return hits
}
