import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { isInside } from './filters.js'
import type { ErrorCode } from './deps.js'

export const OUTSIDE_GRANT = 'files.search.query path is outside the granted roots'

export interface GrantFailure {
  code: ErrorCode
  explanation: string
}

function errno(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function isInsideAny(candidate: string, roots: readonly string[]): boolean {
  return roots.some((root) => isInside(root, candidate))
}

/** Roots are realpath'd so a symlink grant and a symlink request meet. A relative root is refused before it can resolve against the working directory. */
export async function resolveGrantedRoots(
  roots: readonly string[],
): Promise<{ ok: true; roots: string[] } | { ok: false; error: GrantFailure }> {
  if (roots.length === 0) return { ok: false, error: { code: 'E_DENIED', explanation: OUTSIDE_GRANT } }
  const resolved: string[] = []
  for (const root of roots) {
    if (!path.isAbsolute(root)) {
      return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: 'files.search.query roots must be absolute' } }
    }
    try {
      resolved.push(await realpath(root))
    } catch (error) {
      const code = errno(error)
      if (code === 'ENOENT') continue
      if (code === 'EACCES' || code === 'EPERM') {
        return { ok: false, error: { code: 'E_DENIED', explanation: 'files.search.query cannot read the root directory' } }
      }
      return { ok: false, error: { code: 'E_UNSUPPORTED', explanation: 'files.search.query cannot search that path' } }
    }
  }
  return { ok: true, roots: resolved }
}
