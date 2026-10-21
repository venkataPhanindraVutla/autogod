import { readFileSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { GatewayError } from './errors.js'

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export interface ResolvedAttachment {
  name: string
  size: number
  /** Real path after symlink resolution, inside a granted root. */
  path: string
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Checks each path is a regular file under a granted root and that the total is within 25 MB. */
export function resolveAttachments(paths: readonly string[], roots: readonly string[]): ResolvedAttachment[] {
  if (paths.length === 0) return []
  if (roots.length === 0) throw new GatewayError('E_DENIED', 'no folder is granted for attachments')
  const realRoots = roots.map((root) => {
    try {
      return realpathSync(root)
    } catch {
      return path.resolve(root)
    }
  })
  let total = 0
  const out = paths.map((candidate) => {
    let real: string
    let size: number
    try {
      real = realpathSync(candidate)
      const stat = statSync(real)
      if (!stat.isFile()) throw new Error('not a file')
      size = stat.size
    } catch {
      throw new GatewayError('E_DENIED', 'an attachment does not exist or is not a file')
    }
    if (!realRoots.some((root) => inside(root, real))) {
      throw new GatewayError('E_DENIED', 'an attachment is outside the granted folders')
    }
    total += size
    return { name: path.basename(real), size, path: real }
  })
  if (total > MAX_ATTACHMENT_BYTES) throw new GatewayError('E_DENIED', 'attachments exceed the 25 MB limit')
  return out
}

/** Reads resolved attachments at send time; connectors call this and never keep the bytes. */
export function readAttachments(paths: readonly string[]): { name: string; data: Buffer }[] {
  let total = 0
  return paths.map((file) => {
    const data = readFileSync(file)
    total += data.length
    if (total > MAX_ATTACHMENT_BYTES) throw new GatewayError('E_DENIED', 'attachments exceed the 25 MB limit')
    return { name: path.basename(file), data }
  })
}
