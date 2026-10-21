import { defineCapability, z } from './deps.js'

const noNul = (value: string) => !value.includes('\0')

/**
 * `path` is the directory to search. It is named so the policy engine can
 * see a path argument. The tool itself refuses relative paths, including
 * `~`, so a call cannot fall back onto the process working directory.
 */
export const FilesSearchArgsSchema = z
  .object({
    path: z.string().min(1).max(4096).refine(noNul, { message: 'path is not valid' }),
    roots: z.array(z.string().min(1).max(4096).refine(noNul, { message: 'roots are not valid' })).min(1),
    name: z
      .string()
      .min(1)
      .max(255)
      .regex(/^[^/\\]+$/)
      .refine(noNul, { message: 'name is not valid' })
      .optional(),
    content: z.string().min(1).max(4096).refine(noNul, { message: 'content is not valid' }).optional(),
    extension: z
      .string()
      .regex(/^[A-Za-z0-9]+$/)
      .max(32)
      .optional(),
    author: z.string().min(1).max(256).refine(noNul, { message: 'author is not valid' }).optional(),
    min_bytes: z.number().int().nonnegative().optional(),
    max_bytes: z.number().int().nonnegative().optional(),
    created_after: z.iso.datetime().optional(),
    created_before: z.iso.datetime().optional(),
    modified_after: z.iso.datetime().optional(),
    modified_before: z.iso.datetime().optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    const hasCriterion =
      args.name !== undefined ||
      args.content !== undefined ||
      args.extension !== undefined ||
      args.author !== undefined ||
      args.min_bytes !== undefined ||
      args.max_bytes !== undefined ||
      args.created_after !== undefined ||
      args.created_before !== undefined ||
      args.modified_after !== undefined ||
      args.modified_before !== undefined
    if (!hasCriterion) {
      ctx.addIssue({
        code: 'custom',
        message: 'files.search.query needs a name, content query, or a filter',
        path: ['path'],
      })
    }
    if (args.min_bytes !== undefined && args.max_bytes !== undefined && args.min_bytes > args.max_bytes) {
      ctx.addIssue({
        code: 'custom',
        message: 'min_bytes cannot exceed max_bytes',
        path: ['min_bytes'],
      })
    }
    if (
      args.created_after !== undefined &&
      args.created_before !== undefined &&
      Date.parse(args.created_after) > Date.parse(args.created_before)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'created_after cannot be later than created_before',
        path: ['created_after'],
      })
    }
    if (
      args.modified_after !== undefined &&
      args.modified_before !== undefined &&
      Date.parse(args.modified_after) > Date.parse(args.modified_before)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'modified_after cannot be later than modified_before',
        path: ['modified_after'],
      })
    }
  })

export type FilesSearchArgs = z.infer<typeof FilesSearchArgsSchema>

export const filesSearchCapability = defineCapability({
  id: 'files.search.query',
  tier: 0,
  rungs: ['T0'],
  // The contract package and this folder resolve the same zod pin through
  // different paths, so tsc treats the two ZodType brands as distinct.
  args: FilesSearchArgsSchema as never,
  dry_run: false,
  idempotency_key: 'files.search.query:declared',
  tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
})
