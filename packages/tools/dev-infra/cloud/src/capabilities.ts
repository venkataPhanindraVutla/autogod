import { defineCapability } from '@omnis/capability-spec'
import { CloudMutateArgsSchema, CloudReadArgsSchema } from './schema.js'

export const cloudReadCapability = defineCapability({
  id: 'dev.cloud.read',
  tier: 0,
  rungs: ['T0'],
  args: CloudReadArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.cloud.read',
  tier_escalation: [{ trigger: 'prod_cloud_profile', raise_to: 3 }],
})

/** Mutations are tier 3 already, so prod_cloud_profile cannot raise them further. */
export const cloudMutateCapability = defineCapability({
  id: 'dev.cloud.mutate',
  tier: 3,
  rungs: ['T0'],
  args: CloudMutateArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.cloud.mutate',
  tier_escalation: [],
})

export const cloudCapabilities = [cloudReadCapability, cloudMutateCapability] as const
