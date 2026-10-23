import type { ErrorCode } from '@omnis/capability-spec'
import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import { redact, type ToolResultBody } from '@omnis/shared'

const SECRET_LINE = /(password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]/i

/** Explanations stay fixed phrases. redact is the backstop if one ever carries a token. */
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

export function applied(before: unknown, after: unknown, undoHandle: string): ToolResultBody {
  return {
    ok: true,
    dry_run: false,
    before,
    after,
    undo_handle: undoHandle,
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

/**
 * Free-text CLI output can carry a token redact's key list never sees.
 * Assignment-shaped lines are dropped before the cap so a value cannot
 * survive by sitting past the pattern list.
 */
export function publicText(stdout: string): string | null {
  if (stdout.length > 1_000_000) return null
  const redacted = redact(stdout)
  if (typeof redacted !== 'string') return null
  const lines = redacted.split('\n').map((line) => (SECRET_LINE.test(line) ? '[redacted]' : line))
  const text = lines.join('\n')
  return text.length > 4000 ? text.slice(0, 4000) : text
}

export function publish(result: ToolResultBody): ToolResult {
  const explanation = result.error ? scrub(result.error.explanation) : undefined
  return ToolResultSchema.parse({
    ...result,
    before: redact(result.before),
    after: redact(result.after),
    // The approval fields are kept (ADR-0011): the executor reads them to ask for the right tier. They carry no text.
    error:
      result.error && explanation
        ? {
            code: result.error.code,
            explanation,
            ...(result.error.required_tier !== undefined ? { required_tier: result.error.required_tier } : {}),
            ...(result.error.required_triggers !== undefined ? { required_triggers: [...result.error.required_triggers] } : {}),
          }
        : undefined,
  })
}
