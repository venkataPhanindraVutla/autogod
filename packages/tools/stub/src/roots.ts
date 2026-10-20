import path from 'node:path'
import { errnoCode } from './path-args.js'
import type { StubFs } from './fs-io.js'

export type RootGate =
  | { status: 'inside'; canonical: string; exists: boolean }
  | { status: 'outside' }
  | { status: 'denied' }
  | { status: 'error'; code: string | undefined }

function inside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

/**
 * Canonicalize granted roots, then the candidate. A path that is outside
 * after resolution is rejected before realpath, so the file is not statted.
 */
export async function gatePath(filePath: string, roots: readonly string[], fs: StubFs): Promise<RootGate> {
  const given: string[] = []
  const canonicalRoots: string[] = []
  for (const root of roots) {
    if (!path.isAbsolute(root)) return { status: 'outside' }
    const resolved = path.resolve(root)
    given.push(resolved)
    try {
      canonicalRoots.push(await fs.realpath(resolved))
    } catch (error) {
      const code = errnoCode(error)
      if (code === 'EACCES' || code === 'EPERM') return { status: 'denied' }
      if (code === 'ENOENT') return { status: 'outside' }
      return { status: 'error', code }
    }
  }
  const lexical = path.resolve(filePath)
  const anchors = [...given, ...canonicalRoots]
  if (!anchors.some((root) => inside(root, lexical))) return { status: 'outside' }
  try {
    const located = await locate(lexical, fs)
    if (!canonicalRoots.some((root) => inside(root, located.canonical))) return { status: 'outside' }
    return { status: 'inside', canonical: located.canonical, exists: located.exists }
  } catch (error) {
    const code = errnoCode(error)
    if (code === 'EACCES' || code === 'EPERM') return { status: 'denied' }
    return { status: 'error', code }
  }
}

async function locate(lexical: string, fs: StubFs): Promise<{ canonical: string; exists: boolean }> {
  const missing: string[] = []
  let cursor = lexical
  for (;;) {
    try {
      const canonical = await fs.realpath(cursor)
      return { canonical: path.join(canonical, ...missing), exists: missing.length === 0 }
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') throw error
      const parent = path.dirname(cursor)
      if (parent === cursor) throw error
      missing.unshift(path.basename(cursor))
      cursor = parent
    }
  }
}
