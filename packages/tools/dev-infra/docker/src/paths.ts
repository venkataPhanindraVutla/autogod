import { realpathSync } from 'node:fs'
import path from 'node:path'
import type { EscalationTrigger } from '@omnis/capability-spec'

/**
 * /var is a symlink to /private/var on macOS. Comparing the lexical path
 * with realpath would mark a temp dir as outside its own root.
 */
function canonical(candidate: string): string {
  const resolved = path.resolve(candidate)
  const suffix: string[] = []
  let cursor = resolved
  for (;;) {
    try {
      const real = realpathSync(cursor)
      return suffix.length === 0 ? real : path.join(real, ...suffix)
    } catch {
      const parent = path.dirname(cursor)
      if (parent === cursor) return resolved
      suffix.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}

export function rejectPath(candidate: string): boolean {
  return !path.isAbsolute(candidate) || candidate.includes('\0') || candidate.includes('\n') || candidate.includes('\r')
}

function isInside(candidate: string, root: string): boolean {
  const base = canonical(root)
  const resolved = canonical(candidate)
  const relative = path.relative(base, resolved)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** An empty root list grants nothing, matching the policy engine's outside-root rule. */
export function outsideRoots(candidate: string, roots: readonly string[]): boolean {
  if (roots.length === 0) return true
  return roots.every((root) => !isInside(candidate, root))
}

export function pathEscalations(paths: readonly string[], roots: readonly string[]): EscalationTrigger[] {
  return paths.some((candidate) => outsideRoots(candidate, roots)) ? ['path_outside_root'] : []
}

export function projectName(file: string): string {
  const base = path.basename(path.dirname(path.resolve(file))).toLowerCase()
  const cleaned = base.replace(/[^a-z0-9_-]/g, '')
  return cleaned.length > 0 ? cleaned.slice(0, 32) : 'compose'
}
