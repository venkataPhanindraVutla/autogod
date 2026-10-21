import { EscalationTriggerSchema, TierSchema } from '@omnis/capability-spec'
import { z } from 'zod'

export const PolicySchema = z.strictObject({
  allowed_tier: TierSchema,
  triggers: z.array(EscalationTriggerSchema),
})

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/)
const Image = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/)
const Port = z.string().regex(/^[0-9]{1,5}:[0-9]{1,5}$/)
const CommandWord = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/=@+-]*$/)
const Roots = z.array(z.string().min(1)).default([])
const Bin = z.string().regex(/^[A-Za-z0-9_./+-]+$/).default('docker')

export const DockerBuildArgsSchema = z.strictObject({
  context: z.string().min(1),
  dockerfile: z.string().min(1).optional(),
  tag: Image.optional(),
  bin: Bin,
  cwd: z.string().min(1),
  roots: Roots,
  policy: PolicySchema.optional(),
})
export type DockerBuildArgs = z.infer<typeof DockerBuildArgsSchema>

export const DockerRunArgsSchema = z.strictObject({
  image: Image,
  name: Id.optional(),
  publish: z.array(Port).default([]),
  interactive: z.boolean().default(false),
  bin: Bin,
  cwd: z.string().min(1),
  policy: PolicySchema.optional(),
})
export type DockerRunArgs = z.infer<typeof DockerRunArgsSchema>

export const DockerStopArgsSchema = z.strictObject({
  container: Id,
  bin: Bin,
  cwd: z.string().min(1),
  policy: PolicySchema.optional(),
})
export type DockerStopArgs = z.infer<typeof DockerStopArgsSchema>

/**
 * volumes and prune are the same request. Omitting prune while asking to
 * remove volumes is rejected so the call cannot skip the docker_prune trigger.
 */
export const DockerRmArgsSchema = z
  .strictObject({
    container: Id,
    volumes: z.boolean().default(false),
    prune: z.boolean().default(false),
    bin: Bin,
  cwd: z.string().min(1),
    policy: PolicySchema.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.volumes !== args.prune) {
      ctx.addIssue({ code: 'custom', message: 'volumes and prune must match', path: ['prune'] })
    }
  })
export type DockerRmArgs = z.infer<typeof DockerRmArgsSchema>

export const DockerLogsArgsSchema = z.strictObject({
  container: Id,
  follow: z.boolean().default(false),
  stream: z.enum(['cli', 'engine']).default('cli'),
  tail: z.number().int().min(1).max(1000).default(100),
  bin: Bin,
  cwd: z.string().min(1),
  policy: PolicySchema.optional(),
})
export type DockerLogsArgs = z.infer<typeof DockerLogsArgsSchema>

export const DockerExecArgsSchema = z.strictObject({
  container: Id,
  command: z.array(CommandWord).min(1).max(32),
  interactive: z.boolean().default(false),
  bin: Bin,
  cwd: z.string().min(1),
  policy: PolicySchema.optional(),
})
export type DockerExecArgs = z.infer<typeof DockerExecArgsSchema>

export const DockerPruneArgsSchema = z.strictObject({
  target: z.enum(['system', 'volume']),
  resources: z.array(Image).default([]),
  bin: Bin,
  cwd: z.string().min(1),
  policy: PolicySchema.optional(),
})
export type DockerPruneArgs = z.infer<typeof DockerPruneArgsSchema>

export const ComposePlanArgsSchema = z.strictObject({
  file: z.string().min(1),
  roots: Roots,
  policy: PolicySchema.optional(),
})
export type ComposePlanArgs = z.infer<typeof ComposePlanArgsSchema>

export const ComposeUpArgsSchema = z.strictObject({
  file: z.string().min(1),
  services: z.array(Id).default([]),
  bin: Bin,
  cwd: z.string().min(1),
  roots: Roots,
  policy: PolicySchema.optional(),
})
export type ComposeUpArgs = z.infer<typeof ComposeUpArgsSchema>

export const ComposeDownArgsSchema = z
  .strictObject({
    file: z.string().min(1),
    volumes: z.boolean().default(false),
    prune: z.boolean().default(false),
    bin: Bin,
  cwd: z.string().min(1),
    roots: Roots,
    policy: PolicySchema.optional(),
  })
  .superRefine((args, ctx) => {
    if (args.volumes !== args.prune) {
      ctx.addIssue({ code: 'custom', message: 'volumes and prune must match', path: ['prune'] })
    }
  })
export type ComposeDownArgs = z.infer<typeof ComposeDownArgsSchema>
