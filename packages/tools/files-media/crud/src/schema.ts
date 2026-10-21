import { z } from 'zod'

const roots = z.array(z.string().min(1)).min(1)

export const RenameRuleSchema = z
  .object({
    pattern: z.string().min(1).max(128).optional(),
    flags: z.string().regex(/^[giu]*$/).optional(),
    replacement: z.string().max(256).optional(),
    prefix: z.string().max(128).optional(),
    suffix: z.string().max(128).optional(),
    template: z.string().min(1).max(256).optional(),
    start: z.number().int().min(0).max(1_000_000).optional(),
    pad: z.number().int().min(1).max(12).optional(),
  })
  .strict()

export type RenameRule = z.infer<typeof RenameRuleSchema>

export const RenameArgsSchema = z
  .object({
    roots,
    path: z.string().min(1),
    journal_dir: z.string().min(1),
    undo_handle: z.string().min(1).optional(),
    rule: RenameRuleSchema.optional(),
  })
  .strict()

export type RenameArgs = z.infer<typeof RenameArgsSchema>

export const CrudArgsSchema = z
  .object({
    roots,
    action: z.enum(['mkdir', 'write', 'read', 'copy', 'move', 'duplicate', 'rename', 'trash', 'undo']),
    path: z.string().min(1).optional(),
    paths: z.array(z.string().min(1)).min(1).optional(),
    destination: z.string().min(1).optional(),
    content: z.string().optional(),
    recursive: z.boolean().optional(),
    trash_dir: z.string().min(1).optional(),
    journal_dir: z.string().min(1).optional(),
    undo_handle: z.string().min(1).optional(),
    include_body: z.boolean().optional(),
  })
  .strict()

export type CrudArgs = z.infer<typeof CrudArgsSchema>

export const PermissionArgsSchema = z
  .object({
    roots,
    path: z.string().min(1).optional(),
    mode: z.string().regex(/^[0-7]{3,4}$/).optional(),
    hidden: z.boolean().optional(),
    acl: z.string().min(1).optional(),
    owner: z.string().min(1).optional(),
    journal_dir: z.string().min(1).optional(),
    undo_handle: z.string().min(1).optional(),
  })
  .strict()

export type PermissionArgs = z.infer<typeof PermissionArgsSchema>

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
