import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { redact } from '../../../../shared/src/index.js'

/** Same detector the logger uses, so a token that must not be logged must not be staged. */
const SCAN_LIMIT = 1_048_576

const ENV_NAME = /^\.env(?:\..+)?$/
const ENV_ALLOW = new Set(['.env.example', '.env.sample', '.env.template'])

export type ScanHit = 'clean' | 'secret' | 'too-large' | 'symlink' | 'unreadable' | 'missing'

export function textIsSecret(text: string): boolean {
  const redacted = redact(text)
  return typeof redacted !== 'string' || redacted !== text
}

export function nameIsSecret(name: string): boolean {
  return ENV_NAME.test(name) && !ENV_ALLOW.has(name)
}

export async function inspectFile(file: string): Promise<ScanHit> {
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(file)
  } catch {
    return 'missing'
  }
  if (st.isSymbolicLink()) return 'symlink'
  if (!st.isFile()) return 'missing'
  if (nameIsSecret(path.basename(file))) return 'secret'
  if (st.size > SCAN_LIMIT) return 'too-large'
  let body: string
  try {
    body = await readFile(file, 'utf8')
  } catch {
    return 'unreadable'
  }
  return textIsSecret(body) ? 'secret' : 'clean'
}

/**
 * Walks a file or directory. A symlink anywhere aborts the walk: staging must
 * not follow a link out of the repository. `.git` is not a worktree file.
 */
export async function collectFiles(target: string): Promise<string[] | 'symlink' | 'missing'> {
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(target)
  } catch {
    return 'missing'
  }
  if (st.isSymbolicLink()) return 'symlink'
  if (st.isFile()) return [target]
  if (!st.isDirectory()) return 'missing'
  const out: string[] = []
  const entries = await readdir(target, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name === '.git') continue
    const child = path.join(target, entry.name)
    if (entry.isSymbolicLink()) return 'symlink'
    if (entry.isDirectory()) {
      const nested = await collectFiles(child)
      if (typeof nested === 'string') return nested
      out.push(...nested)
    } else if (entry.isFile()) {
      out.push(child)
    }
  }
  return out
}
