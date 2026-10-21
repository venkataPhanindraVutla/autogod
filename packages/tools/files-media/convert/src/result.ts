import { ToolResultSchema, type ErrorCode, type ToolResult } from '../../../../capability-spec/src/index.js'

export function appliedResult(input: {
  dryRun: boolean
  before: unknown
  after: unknown
  undo: string | null
  reason?: string
}): ToolResult {
  if (input.undo === null) {
    return ToolResultSchema.parse({
      ok: true,
      dry_run: input.dryRun,
      before: input.before,
      after: input.after,
      undo_handle: null,
      undo_unavailable_reason: input.reason ?? 'dry run applies nothing',
    })
  }
  return ToolResultSchema.parse({
    ok: true,
    dry_run: input.dryRun,
    before: input.before,
    after: input.after,
    undo_handle: input.undo,
  })
}

export function failedResult(input: {
  dryRun: boolean
  code: ErrorCode
  explanation: string
  before?: unknown
  after?: unknown
  undo?: string | null
  reason?: string
}): ToolResult {
  const explanation = input.explanation.length > 0 ? input.explanation : 'the operation failed'
  if (input.undo) {
    return ToolResultSchema.parse({
      ok: false,
      dry_run: input.dryRun,
      before: input.before ?? null,
      after: input.after ?? null,
      undo_handle: input.undo,
      error: { code: input.code, explanation },
    })
  }
  return ToolResultSchema.parse({
    ok: false,
    dry_run: input.dryRun,
    before: input.before ?? null,
    after: input.after ?? null,
    undo_handle: null,
    undo_unavailable_reason: input.reason ?? 'the operation did not leave a change to undo',
    error: { code: input.code, explanation },
  })
}
