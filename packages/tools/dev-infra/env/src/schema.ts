import { EscalationTriggerSchema, TierSchema, type TierEscalation } from '@omnis/capability-spec'
import { z } from 'zod'

export const PolicySchema = z.strictObject({
  allowed_tier: TierSchema,
  triggers: z.array(EscalationTriggerSchema),
})

export type Policy = z.infer<typeof PolicySchema>

const roots = z.array(z.string().min(1)).min(1)

export const EnvArgsSchema = z.strictObject({
  action: z.enum(['inspect', 'set', 'append', 'clear', 'undo']),
  target: z.enum(['profile', 'registry']).default('profile'),
  profile: z.string().min(1).optional(),
  key: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/).optional(),
  value: z.string().max(1024).optional(),
  roots,
  journal_dir: z.string().min(1).optional(),
  undo_handle: z.string().min(1).optional(),
  policy: PolicySchema.optional(),
})

export type EnvArgs = z.infer<typeof EnvArgsSchema>

export const RuntimeArgsSchema = z.strictObject({
  action: z.enum(['inspect', 'pin', 'venv', 'undo']),
  manager: z.enum(['mise', 'venv', 'conda', 'nvm', 'pyenv', 'rbenv']).optional(),
  language: z.enum(['python', 'node', 'ruby', 'go', 'rust', 'java']).optional(),
  version: z.string().regex(/^[0-9][A-Za-z0-9._+-]{0,32}$/).optional(),
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,64}$/).optional(),
  global: z.boolean().optional(),
  cwd: z.string().min(1),
  roots,
  journal_dir: z.string().min(1).optional(),
  undo_handle: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive(),
  policy: PolicySchema.optional(),
})

export type RuntimeArgs = z.infer<typeof RuntimeArgsSchema>

export const PkgArgsSchema = z.strictObject({
  action: z.enum(['install', 'update', 'pin', 'audit', 'remove', 'undo']),
  manager: z.enum(['npm', 'pip', 'cargo', 'gem', 'composer', 'go']),
  packages: z.array(pkgName()).max(32).optional(),
  venv: z.string().min(1).optional(),
  global: z.boolean().optional(),
  cwd: z.string().min(1),
  roots,
  journal_dir: z.string().min(1).optional(),
  undo_handle: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive(),
  policy: PolicySchema.optional(),
})

export type PkgArgs = z.infer<typeof PkgArgsSchema>

export const SysArgsSchema = z.strictObject({
  action: z.enum(['query', 'install', 'upgrade', 'uninstall', 'undo']),
  manager: z.enum(['homebrew', 'apt', 'dnf', 'winget', 'choco', 'script']),
  packages: z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9@+._-]{0,127}$/)).max(32).optional(),
  script_url: z.string().max(2048).optional(),
  /** winget only: `user` (default, tier 2) installs for this account; `machine` needs elevation (tier 3). */
  scope: z.enum(['user', 'machine']).optional(),
  cwd: z.string().min(1),
  roots,
  journal_dir: z.string().min(1).optional(),
  undo_handle: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive(),
  policy: PolicySchema.optional(),
})

export type SysArgs = z.infer<typeof SysArgsSchema>

/** Scoped npm names and module paths. Quotes, globs and whitespace never match, so a name cannot become shell syntax. */
function pkgName(): z.ZodString {
  return z.string().regex(/^(?:@[A-Za-z0-9][A-Za-z0-9._-]*\/)?[A-Za-z0-9][A-Za-z0-9._+-]{0,64}(?:\/[A-Za-z0-9][A-Za-z0-9._+-]{0,64}){0,6}$/)
}

export const PATH_OUTSIDE: readonly TierEscalation[] = [{ trigger: 'path_outside_root', raise_to: 3 }]

export function asArgs(schema: z.ZodType): {
  parse(input: unknown): unknown
  toJSONSchema(): Record<string, unknown>
} {
  return {
    parse(input: unknown) {
      return schema.parse(input)
    },
    toJSONSchema() {
      return z.toJSONSchema(schema) as Record<string, unknown>
    },
  }
}
