import type { FilesSearchArgs } from './schema.js'

/**
 * Linux candidate lists (ADR-0010 §7): `plocate`, then `locate`, then a directory walk with `fd`
 * (`fdfind` on Debian) or `rg --files`. They name files only; size and dates are read with `stat`
 * by the host, and content goes to ripgrep exactly as on macOS. All output is NUL separated so a
 * newline in a file name cannot split a record.
 */
export type LocateTool = 'plocate' | 'locate' | 'fd' | 'fdfind' | 'rg'

export const LINUX_LIST_ORDER: readonly LocateTool[] = ['plocate', 'locate', 'fd', 'fdfind', 'rg']

/** Characters that are special in a POSIX extended regular expression. */
function escapeRegex(text: string): string {
  return text.replace(/[.^$*+?()[\]{}|\\]/g, '\\$&')
}

export function locateArgs(root: string): string[] {
  // `-r` takes a regular expression over the whole path; `--regex` makes it extended.
  return ['-0', '--regex', `^${escapeRegex(root.replace(/\/+$/, ''))}/`]
}

export function walkCommand(tool: 'fd' | 'fdfind' | 'rg', root: string): { bin: string; args: string[] } {
  if (tool === 'rg') return { bin: 'rg', args: ['--files', '--null', '--hidden', '--no-ignore', '--', root] }
  // `.` matches every name; the root is the search path, so results are absolute.
  return { bin: tool, args: ['--type', 'f', '--hidden', '--no-ignore', '--print0', '--absolute-path', '.', root] }
}

export function parseNulPaths(stdout: string, root: string): string[] {
  const prefix = `${root.replace(/\/+$/, '')}/`
  const seen = new Set<string>()
  for (const entry of stdout.split('\0')) {
    if (entry.length === 0 || !entry.startsWith(prefix)) continue
    seen.add(entry)
  }
  return [...seen]
}

/** Filters Linux has no metadata index for. A file's author is not stored by the file system. */
export function unsupportedLinuxFilter(args: FilesSearchArgs): string | null {
  if (args.author !== undefined) return 'files.search.query cannot filter by author on Linux: the file system keeps no author metadata'
  return null
}
