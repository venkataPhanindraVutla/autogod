/**
 * What an event or a status may say about a tool result. Values are not
 * copied unless they are numbers or booleans: a string can be a file body or
 * page text (AGENTS.md rule 5), so only field names travel for those.
 */
import type { ToolResult } from '@omnis/capability-spec'
import { redact } from '@omnis/shared'
import { CAPS, type ResultSummary } from '../ipc/index.js'

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function summarizeResult(result: ToolResult): ResultSummary {
  const after = record(result.after)
  const scalars: Record<string, number | boolean> = {}
  const fields: string[] = []
  for (const [key, value] of Object.entries(after)) {
    if (fields.length >= 30) break
    fields.push(key.slice(0, 100))
    if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') scalars[key.slice(0, 100)] = value
  }
  return {
    ok: result.ok,
    dry_run: result.dry_run,
    error_code: result.error?.code ?? null,
    fields,
    scalars,
    untrusted_source: result.untrusted?.source ?? null,
  }
}

export function cap(text: string, limit: number): string {
  return text.length > limit ? text.slice(0, limit) : text
}

/** A user request or model question as a capped, redacted excerpt. */
export function excerpt(text: string, limit: number = CAPS.excerpt): string {
  const safe = redact(text)
  return cap(typeof safe === 'string' ? safe : '', limit)
}
