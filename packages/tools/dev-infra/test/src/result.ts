import { ToolResultSchema, redact, type Logger, type ToolResult, type ToolResultBody } from './deps.js'

type ToolErrorCode = NonNullable<ToolResultBody['error']>['code']

/** Fixed text only. Runner output and paths can carry secrets and file bodies. */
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
  partial?: { after: unknown; reason: string },
): ToolResultBody {
  if (partial) {
    return {
      ok: false,
      dry_run: dryRun,
      before,
      after: partial.after,
      undo_handle: null,
      undo_unavailable_reason: partial.reason,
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
  undoUnavailableReason: string,
): ToolResultBody {
  return {
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: null,
    undo_unavailable_reason: undoUnavailableReason,
  }
}

export function settle(
  logger: Logger,
  event: string,
  result: ToolResultBody,
  fields?: Record<string, unknown>,
): ToolResult {
  const parsed = ToolResultSchema.parse(result)
  logger.info(event, { code: parsed.error?.code ?? 'ok', ...(fields ?? {}) })
  return parsed
}
