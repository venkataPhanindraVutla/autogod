import { ToolResultSchema, redact, type Logger, type ToolResult, type ToolResultBody } from './deps.js'

type ToolErrorCode = NonNullable<ToolResultBody['error']>['code']

/** Fixed text only. URLs, headers and bodies can carry tokens. */
export function explain(text: string): string {
  const redacted = redact(text)
  return typeof redacted === 'string' && redacted.length > 0 ? redacted : 'request refused'
}

export function failed(dryRun: boolean, code: ToolErrorCode, explanation: string, before: unknown = null): ToolResultBody {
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

export function succeeded(dryRun: boolean, before: unknown, after: unknown, undoUnavailableReason: string): ToolResultBody {
  return {
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: undoUnavailableReason,
  }
}

export function settle(logger: Logger, result: ToolResultBody, fields?: Record<string, unknown>): ToolResult {
  const parsed = ToolResultSchema.parse(result)
  logger.info('dev.http.request', { code: parsed.error?.code ?? 'ok', ...(fields ?? {}) })
  return parsed
}
