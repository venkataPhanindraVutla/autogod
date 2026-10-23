import path from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import {
  createLogger,
  redact,
  type ErrorCode,
  type Logger,
  type ToolContext,
  type ToolResultBody,
} from './deps.js'
import { fileExtension, matchesFilters, type ListedFile } from './filters.js'
import { OUTSIDE_GRANT, isInsideAny, resolveGrantedRoots } from './grants.js'
import type { ContentHit, SearchHost } from './host.js'
import type { FilesSearchArgs } from './schema.js'

const READ_ONLY_REASON = 'read-only search has nothing to undo'
const SNIPPET_CHARS = 200
const MAX_MATCHES = 50

export interface SearchHit {
  path: string
  bytes: number
  extension: string
  created_at: string
  modified_at: string
  authors: readonly string[]
  content_matches?: readonly { line: number; text: string }[]
  content_truncated?: true
}

function snippet(text: string): string {
  const cut = text.length > SNIPPET_CHARS ? text.slice(0, SNIPPET_CHARS) : text
  const redacted = redact(cut)
  return typeof redacted === 'string' ? redacted : ''
}

function normalize(filePath: string): string {
  return path.normalize(path.resolve(filePath))
}

function groupMatches(files: readonly ListedFile[], matches: readonly ContentHit[]): Map<string, ContentHit[]> {
  const canonical = new Map<string, string>()
  for (const file of files) canonical.set(normalize(file.path), file.path)
  const grouped = new Map<string, ContentHit[]>()
  for (const hit of matches) {
    const key = canonical.get(normalize(hit.path))
    if (!key) continue
    const list = grouped.get(key)
    if (list) list.push(hit)
    else grouped.set(key, [hit])
  }
  return grouped
}

function toHit(file: ListedFile, matches: readonly ContentHit[] | undefined): SearchHit {
  const hit: SearchHit = {
    path: file.path,
    bytes: file.bytes,
    extension: fileExtension(file.path),
    created_at: file.createdAt,
    modified_at: file.modifiedAt,
    authors: [...file.authors],
  }
  if (!matches) return hit
  const ordered = [...matches].sort((left, right) => left.line - right.line)
  hit.content_matches = ordered.slice(0, MAX_MATCHES).map((match) => ({
    line: match.line,
    text: snippet(match.text),
  }))
  if (ordered.length > MAX_MATCHES) hit.content_truncated = true
  return hit
}

function errno(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export async function executeSearch(
  args: FilesSearchArgs,
  ctx: ToolContext,
  host: SearchHost,
  logger: Logger = createLogger(),
): Promise<ToolResultBody> {
  const fail = (code: ErrorCode, explanation: string, after: unknown = null): ToolResultBody => {
    logger.error('files.search.failed', { code })
    return {
      ok: false,
      dry_run: ctx.dryRun,
      before: null,
      after,
      undo_handle: null,
      undo_unavailable_reason: READ_ONLY_REASON,
      error: { code, explanation },
    }
  }

  if (ctx.signal?.aborted) {
    return fail('E_TIMEOUT', 'files.search.query was aborted before it finished')
  }
  if (!path.isAbsolute(args.path)) {
    return fail('E_UNSUPPORTED', 'files.search.query path must be absolute')
  }

  // ADR-0011: the roots are the harness's. With none, nothing is searched and nothing about the path is revealed.
  if ((ctx.grant?.roots ?? []).length === 0) return fail('E_DENIED', OUTSIDE_GRANT)

  let rootStat
  try {
    rootStat = await stat(args.path)
  } catch (error) {
    const code = errno(error)
    if (code === 'ENOENT') return fail('E_UNSUPPORTED', 'files.search.query cannot search a path that does not exist')
    if (code === 'EACCES' || code === 'EPERM') return fail('E_DENIED', 'files.search.query cannot read the root directory')
    return fail('E_UNSUPPORTED', 'files.search.query cannot search that path')
  }
  if (!rootStat.isDirectory()) return fail('E_UNSUPPORTED', 'files.search.query root must be a directory')

  let root: string
  try {
    root = await realpath(args.path)
  } catch (error) {
    const code = errno(error)
    if (code === 'EACCES' || code === 'EPERM') return fail('E_DENIED', 'files.search.query cannot read the root directory')
    return fail('E_UNSUPPORTED', 'files.search.query cannot search that path')
  }

  const granted = await resolveGrantedRoots(ctx.grant?.roots ?? [])
  if (!granted.ok) return fail(granted.error.code, granted.error.explanation)
  if (!isInsideAny(root, granted.roots)) return fail('E_DENIED', OUTSIDE_GRANT)

  const listed = await host.listFiles(root, args, ctx.signal, granted.roots)
  if (!listed.ok) return fail(listed.error.code, listed.error.explanation)

  const inside: ListedFile[] = []
  for (const file of listed.value) {
    let resolved: string
    try {
      resolved = await realpath(file.path)
    } catch (error) {
      const code = errno(error)
      if (code === 'ENOENT') continue
      if (code === 'EACCES' || code === 'EPERM') return fail('E_DENIED', 'files.search.query cannot read the root directory')
      return fail('E_UNSUPPORTED', 'files.search.query cannot search that path')
    }
    if (!isInsideAny(resolved, granted.roots)) return fail('E_DENIED', OUTSIDE_GRANT)
    inside.push({ ...file, path: resolved })
  }
  const filtered = inside.filter((file) => matchesFilters(file, args))
  if (args.content === undefined) {
    const hits = filtered.map((file) => toHit(file, undefined)).sort((left, right) => left.path.localeCompare(right.path))
    logger.info('files.search.done', { count: hits.length })
    return {
      ok: true,
      dry_run: ctx.dryRun,
      before: null,
      after: { hits, count: hits.length },
      undo_handle: null,
      undo_unavailable_reason: READ_ONLY_REASON,
    }
  }

  const content = await host.searchContent(root, filtered, args.content, ctx.signal, granted.roots)
  const matches = content.ok ? content.value : (content.value ?? [])
  const grouped = groupMatches(filtered, matches)
  const hits = filtered
    .filter((file) => grouped.has(file.path))
    .map((file) => toHit(file, grouped.get(file.path)))
    .sort((left, right) => left.path.localeCompare(right.path))

  if (!content.ok) {
    const after = content.error.code === 'E_PARTIAL' ? { hits, count: hits.length } : null
    return fail(content.error.code, content.error.explanation, after)
  }

  logger.info('files.search.done', { count: hits.length })
  return {
    ok: true,
    dry_run: ctx.dryRun,
    before: null,
    after: { hits, count: hits.length },
    undo_handle: null,
    undo_unavailable_reason: READ_ONLY_REASON,
  }
}
