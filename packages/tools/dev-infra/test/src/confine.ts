import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

/**
 * macOS temp dirs are often /var/folders symlinks to /private/var. Compare
 * realpaths or a grant that is the same directory looks like an escape.
 */
export function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

export async function resolveCwd(roots: readonly string[], cwd: string): Promise<string | 'not-directory' | 'outside'> {
  let cwdReal: string
  try {
    cwdReal = await realpath(cwd)
    const stat = await lstat(cwdReal)
    if (!stat.isDirectory()) return 'not-directory'
  } catch {
    return 'not-directory'
  }
  const rootReals: string[] = []
  for (const root of roots) {
    try {
      rootReals.push(await realpath(root))
    } catch {
      return 'outside'
    }
  }
  if (!rootReals.some((root) => inside(root, cwdReal))) return 'outside'
  return cwdReal
}

export async function resolveReport(cwdReal: string, reportPath: string): Promise<string | 'outside' | 'missing-parent'> {
  const lexical = path.resolve(reportPath)
  const base = path.basename(lexical)
  if (base === '' || base === '.' || base === '..') return 'outside'
  let parentReal: string
  try {
    parentReal = await realpath(path.dirname(lexical))
    const parentStat = await lstat(parentReal)
    if (!parentStat.isDirectory()) return 'missing-parent'
  } catch {
    return 'missing-parent'
  }
  if (!inside(cwdReal, parentReal)) return 'outside'
  const final = path.join(parentReal, base)
  if (!inside(cwdReal, final)) return 'outside'
  try {
    const existing = await realpath(final)
    if (!inside(cwdReal, existing)) return 'outside'
    const stat = await lstat(existing)
    if (!stat.isFile()) return 'outside'
    return existing
  } catch {
    return final
  }
}
