import { redact } from '@omnis/shared'
import type { ToolResultBody } from '@omnis/shared'

type ToolErrorCode = NonNullable<ToolResultBody['error']>['code']

/** Fixed text only. Filesystem error messages can echo paths and bodies. */
export function explain(text: string): string {
  const redacted = redact(text)
  return typeof redacted === 'string' && redacted.length > 0 ? redacted : 'request refused'
}

export function errno(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function failed(
  dryRun: boolean,
  code: ToolErrorCode,
  explanation: string,
  before: unknown = null,
  undo: { handle: string; after?: unknown } | undefined = undefined,
): ToolResultBody {
  if (undo) {
    return {
      ok: false,
      dry_run: dryRun,
      before,
      after: undo.after ?? null,
      undo_handle: undo.handle,
      error: { code, explanation: explain(explanation) },
    }
  }
  return {
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the call failed before a reversible change was committed',
    error: { code, explanation: explain(explanation) },
  }
}

export function succeeded(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  undoHandle: string | null,
  undoUnavailableReason?: string,
): ToolResultBody {
  if (undoHandle === null) {
    return {
      ok: true,
      dry_run: dryRun,
      before,
      after,
      undo_handle: null,
      undo_unavailable_reason: undoUnavailableReason ?? 'nothing reversible was committed',
    }
  }
  return { ok: true, dry_run: dryRun, before, after, undo_handle: undoHandle }
}
