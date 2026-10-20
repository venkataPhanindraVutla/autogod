import { lstat } from 'node:fs/promises'
import path from 'node:path'

/**
 * Same character class the policy engine uses for `glob_delete`.
 * Refusing here means a missed policy pass still deletes nothing.
 */
const GLOB = /[*?]/

export const TRASH_DIR = '.omnis-trash'

export function hasGlob(values: readonly string[]): boolean {
  return values.some((value) => GLOB.test(value))
}

export async function resolveRoot(rootArg: string): Promise<string> {
  const resolved = path.resolve(rootArg)
  const stat = await lstat(resolved)
  // Keep the caller's spelling. realpath would rewrite /var to /private/var on
  // macOS and make a lexical allowlist look like it had escaped.
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw Object.assign(new Error('root'), { code: 'ENOTDIR' })
  }
  return resolved
}

/** Lexical containment. A symlink is checked separately so it cannot escape. */
export function insideRoot(root: string, candidate: string): string | null {
  const resolved = path.resolve(root, candidate)
  const relative = path.relative(root, resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null
  return resolved
}

export function relativeInside(root: string, abs: string): string | null {
  const relative = path.relative(root, abs)
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null
  return relative === '' ? '.' : relative
}

export function isTrashPath(relative: string): boolean {
  return relative === TRASH_DIR || relative.startsWith(`${TRASH_DIR}/`)
}
