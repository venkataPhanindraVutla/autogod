import { realpath } from 'node:fs/promises'
import path from 'node:path'

export const OUTSIDE_ROOT = 'a path is outside the granted roots'

/**
 * realpath follows symlinks. A path is allowed only when that result sits
 * inside a granted root. An empty root list allows nothing, matching policy.
 */
export async function confine(
  filePath: string,
  roots: readonly string[],
): Promise<{ ok: true; path: string } | { ok: false }> {
  const resolved = await resolvePath(filePath)
  if (!resolved || roots.length === 0) return { ok: false }
  for (const root of roots) {
    const realRoot = await resolvePath(root)
    if (realRoot && inside(resolved, realRoot)) return { ok: true, path: resolved }
  }
  return { ok: false }
}

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

async function resolvePath(filePath: string): Promise<string | null> {
  let cursor = path.resolve(filePath)
  const missing: string[] = []
  while (true) {
    try {
      const real = await realpath(cursor)
      return missing.reduceRight((acc, name) => path.join(acc, name), real)
    } catch (error) {
      if (errno(error) !== 'ENOENT') return null
      const parent = path.dirname(cursor)
      if (parent === cursor) return null
      missing.push(path.basename(cursor))
      cursor = parent
    }
  }
}

function errno(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
