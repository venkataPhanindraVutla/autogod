import { z } from 'zod'
import { PageRangesSchema } from './ranges.js'

const roots = z.array(z.string().min(1)).min(1)
const file = z.string().min(1)

export const ExtractArgsSchema = z
  .object({
    roots,
    path: file,
    first_page: z.number().int().min(1).optional(),
    last_page: z.number().int().min(1).optional(),
  })
  .strict()
export type ExtractArgs = z.infer<typeof ExtractArgsSchema>

export const OcrArgsSchema = z
  .object({
    roots,
    path: file,
    output: file,
    language: z.string().regex(/^[a-z]{3}(\+[a-z]{3}){0,3}$/).optional(),
  })
  .strict()
export type OcrArgs = z.infer<typeof OcrArgsSchema>

const ROTATION = z.union([z.literal(90), z.literal(180), z.literal(270), z.literal(-90)])

export const OrganizeArgsSchema = z.discriminatedUnion('action', [
  z.object({ roots, action: z.literal('merge'), paths: z.array(file).min(2).max(50), output: file }).strict(),
  z
    .object({
      roots,
      action: z.literal('split'),
      path: file,
      ranges: PageRangesSchema,
      output_dir: file,
      output_prefix: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    })
    .strict(),
  z
    .object({ roots, action: z.literal('rotate'), path: file, pages: PageRangesSchema.optional(), degrees: ROTATION, output: file })
    .strict(),
  z.object({ roots, action: z.literal('delete'), path: file, pages: PageRangesSchema, output: file }).strict(),
  z
    .object({
      roots,
      action: z.literal('reorder'),
      path: file,
      order: z.array(z.number().int().min(1)).min(1).max(5000),
      output: file,
    })
    .strict(),
])
export type OrganizeArgs = z.infer<typeof OrganizeArgsSchema>

export const FormListArgsSchema = z.object({ roots, path: file }).strict()
export type FormListArgs = z.infer<typeof FormListArgsSchema>

export const FormFillArgsSchema = z
  .object({
    roots,
    path: file,
    fields: z.record(z.string().min(1).max(256), z.union([z.string().max(10_000), z.boolean()])),
    output: file,
  })
  .strict()
export type FormFillArgs = z.infer<typeof FormFillArgsSchema>

export const StampArgsSchema = z
  .object({
    roots,
    path: file,
    output: file,
    page: z.number().int().min(1),
    x: z.number().min(0),
    y: z.number().min(0),
    stamp: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('text'), text: z.string().min(1).max(200), size: z.number().min(4).max(96).optional() }).strict(),
      z
        .object({
          kind: z.literal('image'),
          image_path: file,
          width: z.number().positive().max(2000),
          height: z.number().positive().max(2000).optional(),
        })
        .strict(),
    ]),
  })
  .strict()
export type StampArgs = z.infer<typeof StampArgsSchema>

export function asArgs(schema: z.ZodType): {
  parse(input: unknown): unknown
  toJSONSchema(): Record<string, unknown>
} {
  return {
    parse(input: unknown) {
      return schema.parse(input)
    },
    toJSONSchema() {
      // transforms have no JSON form; describe the input side
      return z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>
    },
  }
}
