import { promises as fs } from 'node:fs'
import path from 'node:path'

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function canonical(target: string): Promise<string> {
  // Resolve the deepest existing ancestor so a symlink cannot leave the root
  // and a not-yet-created file still gets a verdict.
  const parts: string[] = []
  let current = path.resolve(target)
  for (;;) {
    try {
      const real = await fs.realpath(current)
      return path.join(real, ...parts.reverse())
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') throw error
      const parent = path.dirname(current)
      if (parent === current) return path.resolve(target)
      parts.push(path.basename(current))
      current = parent
    }
  }
}

/** True only when the path stays inside a granted root after symlink resolution. */
export async function insideRoots(target: string, roots: readonly string[]): Promise<boolean> {
  if (!path.isAbsolute(target)) return false
  try {
    const real = await canonical(target)
    for (const root of roots) {
      if (!path.isAbsolute(root)) continue
      if (inside(await canonical(root), real)) return true
    }
  } catch {
    return false
  }
  return false
}
