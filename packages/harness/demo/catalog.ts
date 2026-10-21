import { defineCapability, type Capability } from '@omnis/capability-spec'
import { z } from 'zod'

const echoArgs = z.object({
  text: z.string(),
})

const pathArgs = z.object({
  path: z.string().min(1),
})

export const echoCapability = defineCapability({
  id: 'stub.text.echo',
  tier: 0,
  rungs: ['T0'],
  args: echoArgs,
  dry_run: false,
})

export const fsReadCapability = defineCapability({
  id: 'stub.fs.read',
  tier: 0,
  rungs: ['T0'],
  args: pathArgs,
  dry_run: false,
})

/**
 * Tier 3 and dry-run only. The idempotency key is stable so an executor retry
 * of the preview is the same attempt, not a second delete.
 */
export const fsDeleteCapability = defineCapability({
  id: 'stub.fs.delete',
  tier: 3,
  rungs: ['T0'],
  args: pathArgs,
  dry_run: true,
  idempotency_key: 'stub.fs.delete:dry-run',
})

export const STUB_CAPABILITIES = [echoCapability, fsReadCapability, fsDeleteCapability] as const

export const STUB_DESCRIPTIONS: Record<string, string> = {
  'stub.text.echo': 'Echo a string. Read-only.',
  'stub.fs.read': 'Read a path. Returns existence only.',
  'stub.fs.delete': 'Preview a delete. Dry-run only.',
}

/** Metadata only. The args schema is not a capability-spec field. */
export function stubCatalog(): Capability[] {
  return STUB_CAPABILITIES.map((capability) => ({
    id: capability.id,
    tier: capability.tier,
    rungs: [...capability.rungs],
    dry_run: capability.dry_run,
    ...(capability.idempotency_key !== undefined ? { idempotency_key: capability.idempotency_key } : {}),
    tier_escalation: capability.tier_escalation.map((rule) => ({
      trigger: rule.trigger,
      raise_to: rule.raise_to,
    })),
  }))
}
