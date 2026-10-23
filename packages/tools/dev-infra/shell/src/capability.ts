import { ESCALATION_TRIGGERS, TierSchema, EscalationTriggerSchema, defineCapability } from '@omnis/capability-spec'
import { z } from 'zod'

/**
 * dev.shell.run is tier 2 (moderate: a command can change the machine) on
 * rung T0, the shell itself. Every contract trigger raises to 3. The shell
 * does not invent triggers beyond ESCALATION_TRIGGERS.
 */
export const ShellArgsSchema = z.strictObject({
  command: z.string().min(1),
  cwd: z.string().min(1),
  timeout_ms: z.number().int().positive(),
  roots: z.array(z.string()).default([]),
  org_domains: z.array(z.string()).default([]),
  background: z.boolean().default(false),
  /** ADR-0012: the macOS sandbox has no network unless this is set; setting it raises the call to tier 3. */
  network: z.boolean().default(false),
  policy: z
    .strictObject({
      allowed_tier: TierSchema,
      triggers: z.array(EscalationTriggerSchema),
    })
    .optional(),
})

export type ShellArgs = z.infer<typeof ShellArgsSchema>

export const shellCapability = defineCapability({
  id: 'dev.shell.run',
  tier: 2,
  rungs: ['T0'],
  args: ShellArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.shell.run',
  tier_escalation: ESCALATION_TRIGGERS.map((trigger) => ({ trigger, raise_to: 3 as const })),
})
