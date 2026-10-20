import type { ListedFile } from './filters.js'
import type { FilesSearchArgs } from './schema.js'

const ATTRIBUTE_GAP = '   kMDItem'

function spotString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Content is intentionally absent. Spotlight answers metadata; file bodies
 * go to ripgrep or ripgrep-all so a document is not treated as a predicate.
 */
export function mdfindArgs(root: string, args: FilesSearchArgs): string[] {
  const clauses: string[] = []
  if (args.name !== undefined) clauses.push(`kMDItemFSName == ${spotString(args.name)}c`)
  if (args.extension !== undefined) clauses.push(`kMDItemFSName == ${spotString(`*.${args.extension}`)}c`)
  if (args.author !== undefined) clauses.push(`kMDItemAuthors == ${spotString(args.author)}c`)
  if (args.min_bytes !== undefined) clauses.push(`kMDItemFSSize >= ${args.min_bytes}`)
  if (args.max_bytes !== undefined) clauses.push(`kMDItemFSSize <= ${args.max_bytes}`)
  if (args.created_after !== undefined) {
    clauses.push(`kMDItemContentCreationDate >= $time.iso(${args.created_after})`)
  }
  if (args.created_before !== undefined) {
    clauses.push(`kMDItemContentCreationDate <= $time.iso(${args.created_before})`)
  }
  if (args.modified_after !== undefined) {
    clauses.push(`kMDItemFSContentChangeDate >= $time.iso(${args.modified_after})`)
  }
  if (args.modified_before !== undefined) {
    clauses.push(`kMDItemFSContentChangeDate <= $time.iso(${args.modified_before})`)
  }
  if (clauses.length === 0) clauses.push('kMDItemFSName == "*"c')
  return [
    '-onlyin',
    root,
    '-attr',
    'kMDItemFSSize',
    '-attr',
    'kMDItemAuthors',
    '-attr',
    'kMDItemContentCreationDate',
    '-attr',
    'kMDItemFSContentChangeDate',
    clauses.join(' && '),
  ]
}

const MD_DATE = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?: ([+-]\d{4}))?$/

export function parseMdfindDate(value: string): string | null {
  const match = MD_DATE.exec(value.trim())
  if (!match) return null
  const offset = match[3]
  const iso = offset
    ? `${match[1]}T${match[2]}${offset.slice(0, 3)}:${offset.slice(3)}`
    : `${match[1]}T${match[2]}Z`
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return null
  return new Date(ms).toISOString()
}

function parseAuthors(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed === '(null)') return []
  const quoted = [...trimmed.matchAll(/"((?:\\.|[^"\\])*)"/g)].map((match) =>
    (match[1] ?? '').replace(/\\"/g, '"').replace(/\\\\/g, '\\'),
  )
  const authors = quoted.map((author) => author.trim()).filter((author) => author.length > 0)
  if (authors.length > 0) return authors
  return [trimmed]
}

function parseAttributeLine(line: string): { path: string; attrs: Map<string, string> } | null {
  const trimmed = line.trim()
  if (trimmed.length === 0) return null
  const index = line.indexOf(ATTRIBUTE_GAP)
  if (index === -1) return { path: trimmed, attrs: new Map() }
  const filePath = line.slice(0, index)
  if (filePath.length === 0) return null
  const attrs = new Map<string, string>()
  // The marker includes the attribute prefix, so skip only the three spaces
  // and split the rest on that same gap. Splitting on the full marker would
  // eat `kMDItem` off every attribute after the first.
  for (const part of line.slice(index + 3).split('   ')) {
    const eq = part.indexOf(' = ')
    if (eq === -1) continue
    attrs.set(part.slice(0, eq).trim(), part.slice(eq + 3).trim())
  }
  return { path: filePath, attrs }
}

/** One mdfind -attr record per line. Paths are not logged by the caller. */
export function parseMdfind(stdout: string): ListedFile[] {
  const files: ListedFile[] = []
  for (const line of stdout.split('\n')) {
    const parsed = parseAttributeLine(line.replace(/\r$/, ''))
    if (!parsed) continue
    const size = Number(parsed.attrs.get('kMDItemFSSize'))
    const created = parseMdfindDate(parsed.attrs.get('kMDItemContentCreationDate') ?? '')
    const modified = parseMdfindDate(parsed.attrs.get('kMDItemFSContentChangeDate') ?? '')
    files.push({
      path: parsed.path,
      bytes: Number.isInteger(size) && size >= 0 ? size : 0,
      createdAt: created ?? new Date(0).toISOString(),
      modifiedAt: modified ?? new Date(0).toISOString(),
      authors: parseAuthors(parsed.attrs.get('kMDItemAuthors') ?? ''),
    })
  }
  return files
}
