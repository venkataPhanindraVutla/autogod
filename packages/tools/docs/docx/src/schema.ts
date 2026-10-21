import { z } from 'zod'

const roots = z.array(z.string().min(1)).min(1)
const author = z.string().min(1).max(128)

const Run = z
  .object({
    text: z.string().max(100_000),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
  })
  .strict()

const Image = z
  .object({
    type: z.literal('image'),
    image_path: z.string().min(1).optional(),
    data_base64: z.string().min(1).max(14_000_000).optional(),
    format: z.enum(['png', 'jpg', 'gif', 'bmp']),
    width: z.number().int().min(1).max(4000),
    height: z.number().int().min(1).max(4000),
    alt: z.string().max(500).optional(),
  })
  .strict()
  .refine((value) => (value.image_path === undefined) !== (value.data_base64 === undefined), {
    message: 'give exactly one of image_path or data_base64',
  })

export const BlockSchema = z.union([
  z.object({ type: z.literal('heading'), level: z.number().int().min(1).max(6), text: z.string().max(10_000) }).strict(),
  z
    .object({
      type: z.literal('paragraph'),
      text: z.string().max(100_000).optional(),
      runs: z.array(Run).max(1000).optional(),
    })
    .strict()
    .refine((value) => (value.text === undefined) !== (value.runs === undefined), { message: 'give exactly one of text or runs' }),
  z.object({ type: z.literal('list'), ordered: z.boolean(), items: z.array(z.string().max(10_000)).min(1).max(1000) }).strict(),
  z
    .object({
      type: z.literal('table'),
      rows: z.array(z.array(z.string().max(10_000)).min(1).max(50)).min(1).max(1000),
      header: z.boolean().optional(),
    })
    .strict(),
  Image,
  z.object({ type: z.literal('page_break') }).strict(),
])

export type Block = z.infer<typeof BlockSchema>

export const CreateArgsSchema = z
  .object({
    roots,
    path: z.string().min(1),
    blocks: z.array(BlockSchema).min(1).max(5000),
    title: z.string().max(500).optional(),
    overwrite: z.boolean().optional(),
    backup_dir: z.string().min(1).optional(),
  })
  .strict()

export type CreateArgs = z.infer<typeof CreateArgsSchema>

const matching = {
  match_case: z.boolean().default(true),
  occurrence: z.number().int().min(1).optional(),
  author: author.optional(),
}

export const EditOperationSchema = z.union([
  z
    .object({
      op: z.literal('find_replace'),
      find: z.string().min(1).max(2000),
      replace: z.string().max(100_000),
      tracked: z.boolean().default(false),
      ...matching,
    })
    .strict(),
  z
    .object({
      op: z.literal('add_comment'),
      anchor: z.string().min(1).max(2000),
      text: z.string().min(1).max(10_000),
      initials: z.string().min(1).max(8).optional(),
      ...matching,
    })
    .strict(),
  z
    .object({
      op: z.literal('tracked_insert'),
      anchor: z.string().min(1).max(2000),
      position: z.enum(['before', 'after']),
      text: z.string().min(1).max(100_000),
      ...matching,
    })
    .strict(),
  z.object({ op: z.literal('tracked_delete'), find: z.string().min(1).max(2000), ...matching }).strict(),
  z
    .object({ op: z.literal('accept_changes'), author: author.optional(), ids: z.array(z.number().int().min(0)).min(1).max(10_000).optional() })
    .strict(),
  z
    .object({ op: z.literal('reject_changes'), author: author.optional(), ids: z.array(z.number().int().min(0)).min(1).max(10_000).optional() })
    .strict(),
])

export type EditOperation = z.infer<typeof EditOperationSchema>

export const EditArgsSchema = z
  .object({
    roots,
    path: z.string().min(1),
    /** Absent means the source is changed in place, after a versioned backup. */
    output_path: z.string().min(1).optional(),
    backup_dir: z.string().min(1).optional(),
    operations: z.array(EditOperationSchema).min(1).max(200),
  })
  .strict()

export type EditArgs = z.infer<typeof EditArgsSchema>

export const UndoArgsSchema = z
  .object({
    roots,
    backup_dir: z.string().min(1),
    undo_handle: z.string().min(1),
  })
  .strict()

export type UndoArgs = z.infer<typeof UndoArgsSchema>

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
