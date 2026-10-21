import { ToolResultSchema, type DefinedCapability, type ErrorCode, type ToolResult } from '@omnis/capability-spec'
import type { z } from 'zod'

/** Structural twin of native-os `HelperSession`. A tool may not import another tool. */
export interface GuiHelper {
  call(request: {
    id: string
    method: string
    params?: Record<string, string>
    dry_run?: boolean
  }): Promise<unknown>
}

export interface GuiToolContext {
  dryRun: boolean
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

export function failed(dryRun: boolean, code: ErrorCode, explanation: string, after: unknown = null): ToolResult {
  return {
    ok: false,
    dry_run: dryRun,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'the call failed before a reversible change was committed',
    error: { code, explanation },
  }
}

let sequence = 0

/** Validates the helper reply against the one contract. Anything else is E_UNSUPPORTED. */
export async function callHelper(
  helper: GuiHelper,
  method: string,
  params: Record<string, string>,
  dryRun: boolean,
): Promise<ToolResult> {
  sequence += 1
  let reply: unknown
  try {
    reply = await helper.call({ id: `gui-${sequence}`, method, params, dry_run: dryRun })
  } catch {
    return failed(dryRun, 'E_UNSUPPORTED', 'the GUI helper failed')
  }
  const parsed = ToolResultSchema.safeParse(reply)
  if (!parsed.success) return failed(dryRun, 'E_UNSUPPORTED', 'the GUI helper reply does not match the contract')
  return parsed.data
}

/** Same key, same result: a retried mutation must not click twice. */
export function createIdempotencyCache(max = 256): {
  get(key: string | undefined): ToolResult | undefined
  put(key: string | undefined, result: ToolResult): void
} {
  const seen = new Map<string, ToolResult>()
  return {
    get: (key) => (key ? seen.get(key) : undefined),
    put(key, result) {
      if (!key || !result.ok) return
      seen.set(key, result)
      if (seen.size > max) seen.delete(seen.keys().next().value as string)
    },
  }
}

export interface GuiTool {
  capability: DefinedCapability<z.ZodType>
  run(args: unknown, ctx: GuiToolContext): Promise<ToolResult>
}
