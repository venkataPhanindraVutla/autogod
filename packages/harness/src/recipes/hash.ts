import { createHash } from 'node:crypto'
import type { Capability } from '@omnis/capability-spec'

/** A live capability as the launcher lists it, with its argument schema when the server publishes one. */
export interface LiveCapability {
  capability: Capability
  /** JSON-schema-like description of the args. Hashed canonically; absent means "none published". */
  inputSchema?: unknown
}

/** Key-sorted JSON so two equal contracts hash equal whatever order the server emitted them in. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, inner]) => inner !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * Deterministic sha256 over id, tier, rungs (order kept: lowest first is part
 * of the contract), dry_run, idempotency key, escalations (order-insensitive),
 * untrusted_output and the input schema. Any change to these is drift.
 */
export function contractHash(live: LiveCapability): string {
  const capability = live.capability
  const escalations = capability.tier_escalation
    .map((rule) => ({ trigger: rule.trigger, raise_to: rule.raise_to }))
    .sort((left, right) =>
      left.trigger === right.trigger ? left.raise_to - right.raise_to : left.trigger < right.trigger ? -1 : 1,
    )
  const body = {
    id: capability.id,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? null,
    tier_escalation: escalations,
    untrusted_output: capability.untrusted_output ?? null,
    input_schema: live.inputSchema ?? null,
  }
  return createHash('sha256').update(canonical(body)).digest('hex')
}
