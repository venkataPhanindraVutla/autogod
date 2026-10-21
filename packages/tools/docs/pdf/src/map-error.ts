import { ZodError } from 'zod'
import type { ToolResultBody } from '@omnis/shared'
import { OpError } from './op-error.js'
import { PathRefusal } from './paths.js'
import { failed } from './result.js'

function errno(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

/** The original message is dropped: it can echo a path or document text. */
export function fromError(dryRun: boolean, error: unknown): ToolResultBody {
  if (error instanceof PathRefusal) return failed(dryRun, error.toolCode, error.message)
  if (error instanceof OpError) return failed(dryRun, error.toolCode, error.message)
  if (error instanceof ZodError) return failed(dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
  const code = errno(error)
  if (code === 'ENOENT') return failed(dryRun, 'E_DENIED', 'path does not exist')
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
    return failed(dryRun, 'E_DENIED', 'the file system refused the change')
  }
  if (code === 'EEXIST') return failed(dryRun, 'E_DENIED', 'the destination already exists')
  if (code === 'ETIMEDOUT' || code === 'ABORT_ERR' || (error instanceof Error && error.name === 'AbortError')) {
    return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
  }
  return failed(dryRun, 'E_UNSUPPORTED', 'the PDF engine could not confirm the change')
}
