import { realpath } from 'node:fs/promises'
import path from 'node:path'

/**
 * Relative candidates resolve against a granted root, matching the policy
 * engine's path check. The process cwd is not a root.
 */
export class PathRefusal extends Error {
  readonly toolCode: 'E_DENIED' | 'E_UNSUPPORTED'

  constructor(toolCode: 'E_DENIED' | 'E_UNSUPPORTED', explanation: string) {
    super(explanation)
    this.name = 'PathRefusal'
    this.toolCode = toolCode
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === code
}

function lexicalAgainst(root: string, candidate: string): string | null {
  const resolvedRoot = path.resolve(root)
  const absolute = path.resolve(resolvedRoot, candidate)
  const relative = path.relative(resolvedRoot, absolute)
  if (relative === '') return absolute
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return null
  return absolute
}

export function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  if (relative === '') return true
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false
  return true
}

async function realRootsOf(roots: readonly string[]): Promise<string[]> {
  const real: string[] = []
  for (const root of roots) {
    try {
      real.push(await realpath(path.resolve(root)))
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error
    }
  }
  return real
}

function refuseLexical(candidate: string): void {
  if (candidate.includes('\0')) {
    throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  }
  if (/[*?]/.test(candidate)) {
    throw new PathRefusal('E_UNSUPPORTED', 'glob paths are not expanded')
  }
}

/**
 * `entry` names the directory entry (trash, rename, move) and does not follow
 * a final symlink, so a link cannot drag a target in from outside the root.
 * `follow` is for read, write, copy, and chmod, which would otherwise act on
 * the target. A target outside the roots is refused.
 */
export async function resolveInside(
  roots: readonly string[],
  candidate: string,
  mode: 'entry' | 'follow',
): Promise<string> {
  refuseLexical(candidate)
  const realRoots = await realRootsOf(roots)
  if (realRoots.length === 0) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
  // macOS tmpdir is a symlink (/var → /private/var). A path realpath'd on the
  // way into the journal must still count as inside the granted root.
  let lexical: string | null = null
  for (const root of [...roots, ...realRoots]) {
    lexical = lexicalAgainst(root, candidate)
    if (lexical) break
  }
  if (!lexical) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')

  let realLeaf: string | null = null
  try {
    realLeaf = await realpath(lexical)
  } catch (error) {
    if (isErrno(error, 'ELOOP')) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
    if (!isErrno(error, 'ENOENT')) throw error
  }

  if (realLeaf && mode === 'follow') {
    if (!realRoots.some((root) => contained(root, realLeaf!))) {
      throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
    }
    return realLeaf
  }

  if (realLeaf && realRoots.some((root) => path.resolve(realLeaf!) === root)) {
    return realLeaf
  }

  const suffix: string[] = []
  let cursor = realLeaf ? path.dirname(lexical) : lexical
  if (realLeaf) {
    const base = path.basename(lexical)
    if (base === '.' || base === '..' || base === '') {
      throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
    }
    suffix.push(base)
  }

  let anchor: string | null = null
  while (anchor === null) {
    try {
      anchor = await realpath(cursor)
    } catch (error) {
      if (isErrno(error, 'ELOOP')) throw new PathRefusal('E_DENIED', 'path is not inside a granted root')
      if (!isErrno(error, 'ENOENT')) throw error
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
