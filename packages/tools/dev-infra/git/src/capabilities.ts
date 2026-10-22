import { CapabilitySchema, type Capability, type TierEscalation } from '../../../../capability-spec/src/index.js'

function meta(spec: {
  id: string
  tier: 0 | 1 | 2 | 3
  rungs: readonly ['T0'] | readonly ['T1'] | readonly ['T0', 'T1']
  tier_escalation: readonly TierEscalation[]
  /** A read has no preview and no idempotency key of its own. */
  read?: boolean
}): Capability {
  return CapabilitySchema.parse({
    id: spec.id,
    tier: spec.tier,
    rungs: [...spec.rungs],
    dry_run: spec.read !== true,
    idempotency_key: spec.id,
    tier_escalation: [...spec.tier_escalation],
  })
}

export const cloneCapability = meta({
  id: 'dev.git.clone',
  tier: 1,
  rungs: ['T0', 'T1'],
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['path'] } }],
})

export const commitCapability = meta({
  id: 'dev.git.commit',
  tier: 1,
  rungs: ['T0'],
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['repo', 'paths'] } }],
})

export const pushCapability = meta({
  id: 'dev.git.push',
  tier: 2,
  rungs: ['T1'],
  tier_escalation: [
    { trigger: 'git_force_push', raise_to: 3 },
    { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['repo'] } },
  ],
})

export const resolveCapability = meta({
  id: 'dev.git.resolve',
  tier: 1,
  rungs: ['T0'],
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['repo', 'paths'] } }],
})

/**
 * title and body may carry content built from issues, web pages or email.
 * capability-spec has no field to mark an argument as taint-sensitive, so none
 * is declared here: the harness taint gate (T-016) must treat title and body
 * of this capability as tier >= 2 arguments.
 */
export const prCreateCapability = meta({
  id: 'dev.git.pr_create',
  tier: 2,
  rungs: ['T1'],
  tier_escalation: [
    { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['repo'] } },
    { trigger: 'glob_delete', raise_to: 3 },
    { trigger: 'git_force_push', raise_to: 3 },
  ],
})

export const prViewCapability = meta({
  id: 'dev.git.pr_view',
  tier: 0,
  rungs: ['T1'],
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['repo'] } }],
  read: true,
})
