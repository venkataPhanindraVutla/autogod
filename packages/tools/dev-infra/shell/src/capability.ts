import { ESCALATION_TRIGGERS, defineCapability, type TierEscalation } from '@omnis/capability-spec'
import { z } from 'zod'

/**
 * dev.shell.run is tier 2 (moderate: a command can change the machine) on
 * rung T0, the shell itself. Every contract trigger raises to 3. The shell
 * does not invent triggers beyond ESCALATION_TRIGGERS.
 *
 * Roots, org domains and the approved tier come from the call's grant (ADR-0011),
 * never from these arguments: the schema is strict, so a plan that names one is refused.
 */
export const ShellArgsSchema = z.strictObject({
  command: z.string().min(1),
  cwd: z.string().min(1),
  timeout_ms: z.number().int().positive(),
  background: z.boolean().default(false),
  /** ADR-0012: the macOS sandbox has no network unless this is set; setting it raises the call to tier 3. */
  network: z.boolean().default(false),
})

export type ShellArgs = z.infer<typeof ShellArgsSchema>

/** `resend` belongs to a send's read-back, not to a command. */
const TRIGGERS = ESCALATION_TRIGGERS.filter((trigger) => trigger !== 'resend')

export const shellEscalation: readonly TierEscalation[] = TRIGGERS.map((trigger) =>
  // The working directory is a path the harness can check against the roots before the tool runs.
  trigger === 'path_outside_root'
    ? { trigger, raise_to: 3 as const, when: { path_keys: ['cwd'] } }
    : { trigger, raise_to: 3 as const },
)

export const shellCapability = defineCapability({
  id: 'dev.shell.run',
  tier: 2,
  rungs: ['T0'],
  args: ShellArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.shell.run',
  tier_escalation: shellEscalation,
})
