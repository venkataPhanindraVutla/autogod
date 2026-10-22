import type { FilesSearchArgs } from './schema.js'

/**
 * Windows candidate lists (ADR-0010 §7, T-401): Everything's `es.exe` when installed, else Windows
 * Search through the native helper's `search.query`, else a walk with `rg --files`. Like the Linux
 * lists they name files only; the host stats every candidate, and the TypeScript filters decide
 * what matches. Paths compare case-insensitively and with either separator, because NTFS does and
 * because the tools disagree on which separator they print.
 */
export type WindowsListTool = 'es' | 'helper' | 'rg'

export const WINDOWS_LIST_ORDER: readonly WindowsListTool[] = ['es', 'helper', 'rg']

/** The most files one index answer may name before the call reports a partial result. */
export const WINDOWS_LIST_LIMIT = 50_000

function comparable(value: string): string {
  return value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** True when `entry` is a file path strictly under `root`. */
export function isUnderRoot(entry: string, root: string): boolean {
  const base = comparable(root)
  const full = comparable(entry)
  return full.length > base.length + 1 && full.startsWith(`${base}/`)
}

/**
 * `es.exe -n <limit> /a-d "<root>\"`: files only, whose full path contains the root. Everything
 * matches the path automatically when the search text holds a separator. The trailing separator
 * keeps `C:\work` from matching `C:\work-old`.
 */
export function everythingArgs(root: string): string[] {
  return ['-n', String(WINDOWS_LIST_LIMIT + 1), '/a-d', `${root.replace(/[\\/]+$/, '')}\\`]
}

/** Splits on NUL or line ends (Windows file names hold neither) and keeps files under the root, once each. */
export function parseWindowsPaths(stdout: string, root: string): string[] {
  const seen = new Map<string, string>()
  for (const raw of stdout.split(/\0|\r?\n/)) {
    const entry = raw.trim()
    if (entry.length === 0 || !isUnderRoot(entry, root)) continue
    const key = comparable(entry)
    if (!seen.has(key)) seen.set(key, entry)
  }
  return [...seen.values()]
}

/** Windows keeps no author metadata the lists can read, so an author filter is refused rather than matching nothing. */
export function unsupportedWindowsFilter(args: FilesSearchArgs): string | null {
  if (args.author !== undefined) {
    return 'files.search.query cannot filter by author on Windows: the file listing carries no author metadata'
  }
  return null
}

/** The params of the helper's `search.query`: strings only, filters that narrow the index query. */
export function helperSearchParams(root: string, args: FilesSearchArgs): Record<string, string> {
  const params: Record<string, string> = { root, limit: String(WINDOWS_LIST_LIMIT) }
  if (args.extension !== undefined) params.extension = args.extension
  if (args.min_bytes !== undefined) params.min_bytes = String(args.min_bytes)
  if (args.max_bytes !== undefined) params.max_bytes = String(args.max_bytes)
  return params
}

export const NO_WINDOWS_LIST_TOOL =
  'files.search.query needs Everything (es.exe), the Omnis native helper with Windows Search, or ripgrep to list files on Windows: none is available'
