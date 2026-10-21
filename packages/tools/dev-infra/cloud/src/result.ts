import type { ErrorCode } from '@omnis/capability-spec'
import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import { redact, type ToolResultBody } from '@omnis/shared'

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
    error: { code, explanation },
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

export function irreversible(before: unknown, after: unknown, reason: string): ToolResultBody {
  return {
    ok: true,
    dry_run: false,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: reason,
  }
}

export function observed(before: unknown, after: unknown): ToolResultBody {
  return {
    ok: true,
    dry_run: false,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'a read has nothing to undo',
  }
}

export function publish(result: ToolResultBody): ToolResult {
  const explanation = result.error ? scrub(result.error.explanation) : undefined
  return ToolResultSchema.parse({
    ...result,
    before: redact(result.before),
    after: redact(result.after),
    error: result.error && explanation ? { code: result.error.code, explanation } : undefined,
  })
}
