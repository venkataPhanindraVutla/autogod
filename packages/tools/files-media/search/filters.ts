import path from 'node:path'
import type { FilesSearchArgs } from './schema.js'

export interface ListedFile {
  path: string
  bytes: number
  createdAt: string
  modifiedAt: string
  authors: readonly string[]
}

export function fileExtension(filePath: string): string {
  const base = path.basename(filePath)
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function isInside(root: string, candidate: string): boolean {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(candidate)
  const relative = path.relative(resolvedRoot, resolved)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** Filename globs are `*` and `?` only. The pattern is not a regular expression. */
export function nameMatches(basename: string, pattern: string): boolean {
  let expression = '^'
  for (const char of pattern) {
    if (char === '*') expression += '.*'
    else if (char === '?') expression += '.'
    else expression += char.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  expression += '$'
  return new RegExp(expression, 'i').test(basename)
}

function atOrAfter(value: string, bound: string): boolean {
  return Date.parse(value) >= Date.parse(bound)
}

function atOrBefore(value: string, bound: string): boolean {
  return Date.parse(value) <= Date.parse(bound)
}

export function matchesFilters(file: ListedFile, args: FilesSearchArgs): boolean {
  if (args.extension !== undefined && fileExtension(file.path) !== args.extension.toLowerCase()) return false
  if (args.min_bytes !== undefined && file.bytes < args.min_bytes) return false
  if (args.max_bytes !== undefined && file.bytes > args.max_bytes) return false
  if (args.author !== undefined) {
    const wanted = args.author.toLowerCase()
    if (!file.authors.some((author) => author.toLowerCase() === wanted)) return false
  }
  if (args.name !== undefined && !nameMatches(path.basename(file.path), args.name)) return false
  if (args.created_after !== undefined && !atOrAfter(file.createdAt, args.created_after)) return false
  if (args.created_before !== undefined && !atOrBefore(file.createdAt, args.created_before)) return false
  if (args.modified_after !== undefined && !atOrAfter(file.modifiedAt, args.modified_after)) return false
  if (args.modified_before !== undefined && !atOrBefore(file.modifiedAt, args.modified_before)) return false
  return true
}
