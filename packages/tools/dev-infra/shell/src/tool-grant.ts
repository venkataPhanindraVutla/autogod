import type { Grant } from '@omnis/shared'
import { shellCapability, type ShellArgs } from './capability.js'
import { computeCommand } from './decide.js'

/**
 * Interim, until T-025 step 2 has these tools read their own grant: docker, cloud, the test runner and the codex
 * worktree check build a fixed command, apply their own gate, then run it through the shell. This gives the shell
 * the same answer those tools got before the shell read grants:
 * - `base`: only the shell's own tier, so any raise is refused (the old call that named no policy);
 * - `computed`: exactly what this command computes (the old retry that named the command's own triggers).
 * It exists only inside one tool call; nothing from a plan reaches it. A hard deny gets no grant.
 */
export function toolGrant(args: ShellArgs, roots: readonly string[], approve: 'base' | 'computed'): Grant | undefined {
  const computed = computeCommand(shellCapability, args, { roots, orgDomains: [] })
  if (computed.action === 'deny') return undefined
  const tier = approve === 'computed' ? computed.tier : shellCapability.tier
  return {
    tier,
    triggers: approve === 'computed' ? [...computed.escalations] : [],
    method: tier >= 3 ? 'click' : 'auto',
    roots: [...roots],
    org_domains: [],
    task_id: 'tool-internal',
    node_id: 'tool-internal',
  }
}
