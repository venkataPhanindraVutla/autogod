import { defineCapability, z } from './deps.js'

const pathArg = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => !value.includes('\0'), { message: 'path is not valid' })

const rootsArg = z.array(pathArg).min(1)

const outside = [{ trigger: 'path_outside_root' as const, raise_to: 3 as const }]

export const IdeOpenArgsSchema = z
  .object({
    editor: z.string().min(1).max(32),
    project: pathArg,
    roots: rootsArg,
    undo_handle: z.string().min(1).max(80).optional(),
  })
  .strict()

export type IdeOpenArgs = z.infer<typeof IdeOpenArgsSchema>

export const ideOpenCapability = defineCapability({
  id: 'dev.ide.open',
  tier: 1,
  rungs: ['T0'],
  args: IdeOpenArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.ide.open',
  tier_escalation: outside,
})

export const SearchReplaceArgsSchema = z
  .object({
    root: pathArg,
    roots: rootsArg,
    pattern: z.string().min(1).max(1024).optional(),
    replacement: z.string().max(4096).optional(),
    journal_dir: pathArg.optional(),
    undo_handle: z.string().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (args.undo_handle) {
      if (!args.journal_dir) {
        ctx.addIssue({ code: 'custom', message: 'undo requires a journal directory', path: ['journal_dir'] })
      }
      return
    }
    if (!args.pattern) ctx.addIssue({ code: 'custom', message: 'pattern is required', path: ['pattern'] })
    if (args.replacement === undefined) {
      ctx.addIssue({ code: 'custom', message: 'replacement is required', path: ['replacement'] })
    }
  })

export type SearchReplaceArgs = z.infer<typeof SearchReplaceArgsSchema>

export const searchReplaceCapability = defineCapability({
  id: 'dev.search.replace',
  tier: 1,
  rungs: ['T0'],
  args: SearchReplaceArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.search.replace',
  tier_escalation: outside,
})

export const RefactorArgsSchema = z
  .object({
    root: pathArg,
    roots: rootsArg,
    file: pathArg,
    line: z.number().int().positive().max(1_000_000),
    character: z.number().int().positive().max(100_000),
    new_name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
    language: z.enum(['ts', 'js', 'tsx', 'jsx', 'py', 'go', 'rs']),
    journal_dir: pathArg.optional(),
    undo_handle: z.string().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (args.undo_handle && !args.journal_dir) {
      ctx.addIssue({ code: 'custom', message: 'undo requires a journal directory', path: ['journal_dir'] })
    }
  })

export type RefactorArgs = z.infer<typeof RefactorArgsSchema>

export const refactorCapability = defineCapability({
  id: 'dev.code.refactor',
  tier: 1,
  rungs: ['T0'],
  args: RefactorArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.code.refactor',
  tier_escalation: outside,
})

export const CodexExecArgsSchema = z
  .object({
    worktree: pathArg,
    roots: rootsArg,
    task: z.string().min(1).max(4000).optional(),
    journal_dir: pathArg.optional(),
    undo_handle: z.string().min(1).max(80).optional(),
  })
  .strict()
  .superRefine((args, ctx) => {
    if (args.undo_handle) {
      if (!args.journal_dir) {
        ctx.addIssue({ code: 'custom', message: 'undo requires a journal directory', path: ['journal_dir'] })
      }
      return
    }
    if (!args.task) ctx.addIssue({ code: 'custom', message: 'task is required', path: ['task'] })
  })

export type CodexExecArgs = z.infer<typeof CodexExecArgsSchema>

export const codexExecCapability = defineCapability({
  id: 'dev.codex.exec',
  tier: 1,
  rungs: ['T0'],
  args: CodexExecArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.codex.exec',
  tier_escalation: outside,
})

export function jsonSchema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required,
    properties,
  }
}
