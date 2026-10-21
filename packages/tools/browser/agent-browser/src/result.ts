import {
  ToolResultSchema,
  type ErrorCode,
  type ToolResult,
} from '../../../../capability-spec/src/index.js'
import { redact, type ToolResultBody } from '../../../../shared/src/index.js'
import { BrowserDriverError } from './driver.js'

const WEB = { source: 'web_page' } as const
export const NOT_APPLIED = 'the action was not applied'
export const DRY_RUN = 'dry run applies nothing'
export const NO_UNDO_PAGE = 'a page action cannot be rolled back by this tool'
export const NO_UNDO_FILE = 'the saved file stays until the user removes it; this tool has no delete capability'
export const READ_ONLY = 'read-only; nothing changed'
export const MISMATCH = 'declared page context does not match the page'
export const OUTSIDE_ROOT = 'the path is outside the granted root'
export const NEEDS_KEY = 'a mutation requires an idempotency key on the call'

/** redact is the backstop for anything token-shaped in page-derived text. */
export function finish(result: ToolResult): ToolResultBody {
  return ToolResultSchema.parse({
    ...result,
    before: redact(result.before),
    after: redact(result.after),
  })
}

/** A successful read that hit a wall only the user can pass. */
export function waiting(
  after: unknown,
  needsHuman: NonNullable<ToolResult['needs_human']>,
  untrusted = false,
): ToolResultBody {
  return finish({
    ok: true,
    dry_run: false,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: READ_ONLY,
    needs_human: needsHuman,
    ...(untrusted ? { untrusted: WEB } : {}),
  })
}

export function failed(dryRun: boolean, code: ErrorCode, explanation: string, before: unknown = null): ToolResultBody {
  return finish({
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: NOT_APPLIED,
    error: { code, explanation },
  })
}

export function done(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  undoReason: string,
  untrusted = false,
): ToolResultBody {
  return finish({
    ...(untrusted ? { untrusted: WEB } : {}),
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: dryRun ? DRY_RUN : undoReason,
  })
}

/** Driver failures become contract codes. The message is fixed text, never page content. */
export function fromDriver(dryRun: boolean, error: unknown, before: unknown = null): ToolResultBody {
  if (error instanceof BrowserDriverError) {
    if (error.kind === 'timeout') return failed(dryRun, 'E_TIMEOUT', error.message, before)
    if (error.kind === 'not_found') {
      return failed(dryRun, 'E_DENIED', 'the ref is not on the page; take a new snapshot', before)
    }
    return failed(dryRun, 'E_UNSUPPORTED', error.message, before)
  }
  return failed(dryRun, 'E_UNSUPPORTED', 'the browser could not complete the action', before)
}
