import { redact, type ToolResultBody } from '@omnis/shared'
import type { ErrorCode } from '@omnis/capability-spec'

/** Explanations are fixed phrases. redact is the backstop if a path ever carries a token. */
export function scrub(explanation: string): string {
  const redacted = redact(explanation)
  return typeof redacted === 'string' && redacted.length > 0 ? redacted : 'the change was refused'
}

export function failed(
  dryRun: boolean,
  code: ErrorCode,
  explanation: string,
  before: unknown = null,
): ToolResultBody {
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the change was not applied',
    error: { code, explanation: scrub(explanation) },
  }
}

export function preview(before: unknown, after: unknown): ToolResultBody {
  return {
    ok: true,
    dry_run: true,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'dry run applies nothing',
  }
}

export function applied(before: unknown, after: unknown, undoHandle: string): ToolResultBody {
  return {
    ok: true,
    dry_run: false,
    before,
    after,
    undo_handle: undoHandle,
  }
}

export function unchanged(dryRun: boolean, before: unknown, reason: string): ToolResultBody {
  return {
    ok: true,
    dry_run: dryRun,
    before,
    after: before,
    undo_handle: null,
    undo_unavailable_reason: reason,
  }
}

export function partial(before: unknown, after: unknown, undoHandle: string, explanation: string): ToolResultBody {
  return {
    ok: false,
    dry_run: false,
    before,
    after,
    undo_handle: undoHandle,
    error: { code: 'E_PARTIAL', explanation: scrub(explanation) },
  }
}
