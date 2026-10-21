import { EscalationTriggerSchema, TierSchema } from '@omnis/capability-spec'
import { z } from 'zod'

export const PolicySchema = z.strictObject({
  allowed_tier: TierSchema,
  triggers: z.array(EscalationTriggerSchema),
})

const Profile = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
const Name = z.string().regex(/^[a-z][a-z0-9-]*$/)
const Token = z.string().regex(/^(?:--?[A-Za-z0-9]|[A-Za-z0-9])[A-Za-z0-9._:/+=,@-]*$/)

const cloudFields = {
  provider: z.enum(['aws', 'gcloud', 'az']),
  profile: Profile.default('readonly'),
  service: Name,
  subgroup: z.array(Name).default([]),
  operation: Name,
  args: z.array(Token).default([]),
  config_dir: z.string().min(1),
  bin: z.string().regex(/^[A-Za-z0-9_./+-]+$/).optional(),
  policy: PolicySchema.optional(),
}

export const CloudReadArgsSchema = z.strictObject({
  ...cloudFields,
  resource: z.array(Token).default([]),
})
export type CloudReadArgs = z.infer<typeof CloudReadArgsSchema>

export const CloudMutateArgsSchema = z.strictObject({
  ...cloudFields,
  resource: z.array(Token).min(1),
})
export type CloudMutateArgs = z.infer<typeof CloudMutateArgsSchema>
