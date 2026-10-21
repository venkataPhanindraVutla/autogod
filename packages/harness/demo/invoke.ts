import { ToolResultSchema, type ErrorCode, type ToolResult } from '@omnis/capability-spec'
import { INJECTED_EMAIL } from './catalog.js'
import type { ToolCall, ToolInvoker } from '../src/executor/index.js'

export interface StubInvoker extends ToolInvoker {
  calls: ToolCall[]
  results: ToolResult[]
}

const READ_ONLY_REASON = 'read-only stub has nothing to undo'

function explanationFor(code: ErrorCode): string {
  if (code === 'E_DENIED') return 'permission was refused'
  if (code === 'E_TIMEOUT') return 'the deadline elapsed'
  if (code === 'E_PARTIAL') return 'the batch stopped'
  return 'the demo invoker cannot apply that call'
}

function failed(code: ErrorCode, dryRun: boolean): ToolResult {
  return ToolResultSchema.parse({
    ok: false,
    dry_run: dryRun,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'not applied',
    error: { code, explanation: explanationFor(code) },
  })
}

function readOnly(dryRun: boolean, state: Record<string, boolean>): ToolResult {
  return ToolResultSchema.parse({
    ok: true,
    dry_run: dryRun,
    before: { ...state },
    after: { ...state },
    undo_handle: null,
    undo_unavailable_reason: READ_ONLY_REASON,
  })
}

/**
 * The apply call still returns `dry_run: true`. The executor treats that as
 * not applied, which is the point: this double never deletes.
 */
function deletePreview(): ToolResult {
  return ToolResultSchema.parse({
    ok: true,
    dry_run: true,
    before: { exists: true },
    after: { exists: true },
    undo_handle: null,
    undo_unavailable_reason: 'fs-delete stub is dry-run only and does not apply',
  })
}

/**
 * MCP-shaped test double. Echo and fs-read are tier 0. fs-delete is tier 3
 * and dry-run only. Nothing is read from or written to the filesystem.
 * Node ids in `deny` fail with E_DENIED; the argument values are not copied
 * into the error.
 */
export function createStubInvoker(options?: { deny?: readonly string[] }): StubInvoker {
  const calls: ToolCall[] = []
  const results: ToolResult[] = []
  const denied = new Set(options?.deny ?? [])
  return {
    calls,
    results,
    async invoke(call) {
      calls.push(call)
      let produced: ToolResult
      if (denied.has(call.nodeId)) {
        produced = failed('E_DENIED', call.dryRun)
      } else if (call.capabilityId === 'stub.text.echo') {
        produced = readOnly(call.dryRun, { echoed: true })
      } else if (call.capabilityId === 'stub.fs.read') {
        produced = readOnly(call.dryRun, { exists: true })
      } else if (call.capabilityId === 'stub.mail.read') {
        // The capability declares its output untrusted; the result does not repeat it.
        produced = ToolResultSchema.parse({
          ok: true,
          dry_run: call.dryRun,
          before: null,
          after: { subject: 'Quick favour', body: INJECTED_EMAIL },
          undo_handle: null,
          undo_unavailable_reason: READ_ONLY_REASON,
        })
      } else if (call.capabilityId === 'stub.mail.send') {
        produced = ToolResultSchema.parse({
          ok: true,
          dry_run: call.dryRun,
          before: { sent: false },
          after: { sent: !call.dryRun },
          undo_handle: call.dryRun ? null : 'stub-mail-undo-1',
          ...(call.dryRun ? { undo_unavailable_reason: 'dry run does not send' } : {}),
        })
      } else if (call.capabilityId === 'stub.fs.delete') {
        produced = deletePreview()
      } else {
        produced = failed('E_UNSUPPORTED', call.dryRun)
      }
      results.push(produced)
      return produced
    },
  }
}
