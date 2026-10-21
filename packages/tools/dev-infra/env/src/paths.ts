import { realpath } from 'node:fs/promises'
import path from 'node:path'

export function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === code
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

/**
 * Lexical join against a granted root, then the real path of the existing
 * ancestor. A symlink that leaves the root is refused. Missing leaves are
 * allowed when their parent is inside a root, so a new profile can be created.
 */
export async function resolveInside(roots: readonly string[], candidate: string): Promise<string | null> {
  if (candidate.includes('\0') || /[*?]/.test(candidate)) return null
  const realRoots = await realRootsOf(roots)
  if (realRoots.length === 0) return null

  let lexical: string | null = null
  for (const root of [...roots.map((root) => path.resolve(root)), ...realRoots]) {
    const absolute = path.resolve(root, candidate)
    if (contained(root, absolute) || realRoots.some((real) => contained(real, absolute))) {
      lexical = absolute
      break
    }
  }
  if (!lexical) {
    const absolute = path.resolve(candidate)
    if (realRoots.some((root) => contained(root, absolute))) lexical = absolute
  }
  if (!lexical) return null

  const suffix: string[] = []
  let cursor = lexical
  let anchor: string | null = null
  while (anchor === null) {
    try {
      anchor = await realpath(cursor)
    } catch (error) {
      if (isErrno(error, 'ELOOP')) return null
      if (!isErrno(error, 'ENOENT')) throw error
      const segment = path.basename(cursor)
      if (segment === '.' || segment === '..' || segment === '') return null
      suffix.push(segment)
      const parent = path.dirname(cursor)
      if (parent === cursor) return null
      cursor = parent
    }
  }
  if (!realRoots.some((root) => contained(root, anchor))) return null
  let built = anchor
  for (let index = suffix.length - 1; index >= 0; index -= 1) {
    built = path.join(built, suffix[index]!)
  }
  if (!realRoots.some((root) => contained(root, built))) return null
  if (suffix.length === 0) {
    const resolved = await realpath(built).catch(() => built)
    if (!realRoots.some((root) => contained(root, resolved))) return null
    return resolved
  }
  return built
}
