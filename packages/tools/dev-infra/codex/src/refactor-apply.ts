import { createHash } from 'node:crypto'

export type EditKind = 'identifier' | 'string' | 'comment'

export interface RangeEdit {
  path: string
  start: number
  end: number
  kind?: EditKind
}

export interface FileEdit {
  path: string
  next: Buffer
  previous: Buffer
  mode: number
}

/** Applies engine ranges only. A string or comment kind is never a symbol edit. */
export function applyByteEdits(
  files: ReadonlyMap<string, { bytes: Buffer; mode: number }>,
  edits: readonly RangeEdit[],
  oldName: string,
  newName: string,
): { ok: true; files: FileEdit[] } | { ok: false; explanation: string } {
  const accepted = edits.filter((edit) => edit.kind !== 'string' && edit.kind !== 'comment')
  if (accepted.length === 0) return { ok: false, explanation: 'the symbol was not found by the refactor engine' }
  const grouped = new Map<string, RangeEdit[]>()
  for (const edit of accepted) {
    const list = grouped.get(edit.path)
    if (list) list.push(edit)
    else grouped.set(edit.path, [edit])
  }
  const replacement = Buffer.from(newName, 'utf8')
  const nextFiles: FileEdit[] = []
  for (const [filePath, ranges] of grouped) {
    const current = files.get(filePath)
    if (!current) return { ok: false, explanation: 'the refactor range is stale' }
    const ordered = [...ranges].sort((left, right) => left.start - right.start)
    for (let index = 1; index < ordered.length; index += 1) {
      if (ordered[index]!.start < ordered[index - 1]!.end) return { ok: false, explanation: 'the refactor range is stale' }
    }
    const parts: Buffer[] = []
    let cursor = 0
    for (const range of ordered) {
      if (range.start < cursor || range.end > current.bytes.length || range.start > range.end) {
        return { ok: false, explanation: 'the refactor range is stale' }
      }
      const slice = current.bytes.subarray(range.start, range.end).toString('utf8')
      if (slice !== oldName) return { ok: false, explanation: 'the refactor range is stale' }
      parts.push(current.bytes.subarray(cursor, range.start), replacement)
      cursor = range.end
    }
    parts.push(current.bytes.subarray(cursor))
    nextFiles.push({
      path: filePath,
      previous: current.bytes,
      next: Buffer.concat(parts),
      mode: current.mode,
    })
  }
  return { ok: true, files: nextFiles }
}

export function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Locates the identifier under a 1-based cursor. It does not rewrite the buffer. */
export function symbolAt(text: string, line: number, character: number): string | null {
  let currentLine = 1
  let index = 0
  while (index < text.length && currentLine < line) {
    if (text[index] === '\n') currentLine += 1
    index += 1
  }
  if (currentLine !== line) return null
  const column = character - 1
  if (column < 0) return null
  let cursor = index
  let seen = 0
  while (cursor < text.length && text[cursor] !== '\n' && seen < column) {
    cursor += 1
    seen += 1
  }
  if (seen !== column || cursor > text.length) return null
  const ident = /[A-Za-z0-9_]/
  if (cursor === text.length || !ident.test(text[cursor] ?? '')) {
    if (cursor === index || !ident.test(text[cursor - 1] ?? '')) return null
    cursor -= 1
  }
  let start = cursor
  let end = cursor + 1
  while (start > index && ident.test(text[start - 1] ?? '')) start -= 1
  while (end < text.length && text[end] !== '\n' && ident.test(text[end] ?? '')) end += 1
  const name = text.slice(start, end)
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return null
  return name
}

/** LSP positions are 0-based UTF-16. Returns a UTF-8 byte offset. */
export function utf16Offset(text: string, line: number, character: number): number | null {
  let lineNo = 0
  let index = 0
  while (index < text.length && lineNo < line) {
    if (text[index] === '\n') lineNo += 1
    index += 1
  }
  if (lineNo !== line) return null
  let units = 0
  while (index < text.length && text[index] !== '\n' && units < character) {
    const code = text.charCodeAt(index)
    units += code >= 0xd800 && code <= 0xdbff ? 2 : 1
    index += 1
  }
  if (units < character) return null
  return Buffer.byteLength(text.slice(0, index), 'utf8')
}
