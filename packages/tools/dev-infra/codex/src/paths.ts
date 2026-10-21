import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ErrorCode } from './deps.js'

export class PathRefusal extends Error {
  readonly toolCode: ErrorCode

  constructor(toolCode: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'PathRefusal'
    this.toolCode = toolCode
  }
}

export function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  if (relative === '') return true
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false
  return true
}

function errno(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

function refuseLexical(candidate: string): void {
  if (candidate.includes('\0')) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  if (/[*?]/.test(candidate)) throw new PathRefusal('E_UNSUPPORTED', 'glob paths are not expanded')
}

function lexicalAgainst(root: string, candidate: string): string | null {
  const resolvedRoot = path.resolve(root)
  const absolute = path.resolve(resolvedRoot, candidate)
  if (!contained(resolvedRoot, absolute)) return null
  return absolute
}

async function realRootsOf(roots: readonly string[]): Promise<string[]> {
  const real: string[] = []
  for (const root of roots) {
    try {
      real.push(await realpath(path.resolve(root)))
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error
    }
  }
  return real
}

/**
 * `follow` realpaths the leaf so a symlink cannot name a target outside the
 * grant. A missing leaf is anchored at the nearest existing directory.
 */
export async function resolveInside(roots: readonly string[], candidate: string): Promise<string> {
  refuseLexical(candidate)
  const realRoots = await realRootsOf(roots)
  if (realRoots.length === 0) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  let lexical: string | null = null
  for (const root of [...roots, ...realRoots]) {
    lexical = lexicalAgainst(root, candidate)
    if (lexical) break
  }
  if (!lexical) {
    // /var and /private/var are the same directory. An absolute path in the
    // other spelling still counts when its realpath sits inside a real root.
    if (path.isAbsolute(candidate)) {
      try {
        const realCandidate = await realpath(path.resolve(candidate))
        if (realRoots.some((root) => contained(root, realCandidate))) return realCandidate
      } catch (error) {
        if (errno(error) === 'ELOOP') throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
        if (errno(error) !== 'ENOENT') throw error
      }
    }
    throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  }

  let realLeaf: string | null = null
  try {
    realLeaf = await realpath(lexical)
  } catch (error) {
    if (errno(error) === 'ELOOP') throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
    if (errno(error) !== 'ENOENT') throw error
  }
  if (realLeaf) {
    if (!realRoots.some((root) => contained(root, realLeaf!))) {
      throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
    }
    return realLeaf
  }

  const suffix: string[] = []
  let cursor = lexical
  let anchor: string | null = null
  while (anchor === null) {
    try {
      anchor = await realpath(cursor)
    } catch (error) {
      if (errno(error) === 'ELOOP') throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
      if (errno(error) !== 'ENOENT') throw error
      const segment = path.basename(cursor)
      if (segment === '.' || segment === '..' || segment === '') {
        throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
      }
      suffix.push(segment)
      const parent = path.dirname(cursor)
      if (parent === cursor) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
      cursor = parent
    }
  }
  if (!realRoots.some((root) => contained(root, anchor!))) {
    throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  }
  let built = anchor
  for (let index = suffix.length - 1; index >= 0; index -= 1) {
    built = path.join(built, suffix[index]!)
  }
  if (!realRoots.some((root) => contained(root, built))) {
    throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  }
  return built
}

/** Relative worker paths stay lexical until each existing segment is realpath'd. */
export async function resolveRelativeInside(rootReal: string, relative: string): Promise<string> {
  if (relative.length === 0 || path.isAbsolute(relative) || relative.includes('\0')) {
    throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
  }
  if (/[*?]/.test(relative)) throw new PathRefusal('E_UNSUPPORTED', 'glob paths are not expanded')
  const lexical = path.resolve(rootReal, relative)
  if (!contained(rootReal, lexical)) throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
  const rel = path.relative(rootReal, lexical)
  const parts = rel.split(path.sep).filter((part) => part.length > 0)
  let current = rootReal
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!
    if (part === '.' || part === '..') throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
    current = path.join(current, part)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink()) {
        const target = await realpath(current)
        if (!contained(rootReal, target)) throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
        current = target
        continue
      }
      if (index < parts.length - 1 && !stat.isDirectory()) {
        throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
      }
    } catch (error) {
      if (error instanceof PathRefusal) throw error
      if (errno(error) !== 'ENOENT') throw error
      const rest = parts.slice(index)
      if (rest.some((segment) => segment === '.' || segment === '..')) {
        throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
      }
      let built = current
      for (let restIndex = 1; restIndex < rest.length; restIndex += 1) {
        built = path.join(path.dirname(built), rest[restIndex - 1] ?? part)
      }
      const leaf = path.join(path.dirname(current), ...rest)
      if (!contained(rootReal, leaf)) throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
      return leaf
    }
  }
  if (!contained(rootReal, current)) throw new PathRefusal('E_DENIED', 'an edit is outside the git worktree')
  return current
}

export function relativeTo(root: string, candidate: string): string {
  const relative = path.relative(root, candidate)
  return relative.length === 0 ? '.' : relative
}

export function mapErrno(error: unknown): { code: ErrorCode; explanation: string } | null {
  if (error instanceof PathRefusal) return { code: error.toolCode, explanation: error.message }
  const code = errno(error)
  if (code === 'EACCES' || code === 'EPERM') return { code: 'E_DENIED', explanation: 'permission was refused' }
  if (code === 'ENOENT') return { code: 'E_UNSUPPORTED', explanation: 'the path does not exist' }
  return null
}
