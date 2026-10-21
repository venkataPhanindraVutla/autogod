import { z } from 'zod'

/** Same rule as browser.page.navigate: http and https only. Payment URLs are tiered by the policy engine from `url`. */
const httpUrl = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      const protocol = new URL(value).protocol
      return protocol === 'http:' || protocol === 'https:'
    } catch {
      return false
    }
  }, 'only http and https urls are allowed')

const tabId = z.number().int().nonnegative()

export const MAX_SINGLE_CLOSE = 10
export const MAX_BULK_CLOSE = 200

export const listArgs = z.object({ window_id: z.number().int().nonnegative().optional() }).strict()
export const openArgs = z.object({ url: httpUrl, active: z.boolean().optional(), pinned: z.boolean().optional() }).strict()
export const closeArgs = z.object({ tab_ids: z.array(tabId).min(1).max(MAX_SINGLE_CLOSE) }).strict()
export const closeManyArgs = z
  .object({ tab_ids: z.array(tabId).min(MAX_SINGLE_CLOSE + 1).max(MAX_BULK_CLOSE) })
  .strict()
export const focusArgs = z.object({ tab_id: tabId }).strict()
export const pinArgs = z.object({ tab_id: tabId, pinned: z.boolean().default(true) }).strict()
export const incognitoArgs = z.object({ url: httpUrl.optional() }).strict()

export const GROUP_COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'] as const

export const groupArgs = z
  .object({
    action: z.enum(['create', 'add', 'update', 'ungroup']),
    tab_ids: z.array(tabId).min(1).max(MAX_BULK_CLOSE).optional(),
    group_id: z.number().int().nonnegative().optional(),
    title: z.string().max(200).optional(),
    color: z.enum(GROUP_COLORS).optional(),
    collapsed: z.boolean().optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    const need = (ok: boolean, message: string) => {
      if (!ok) ctx.addIssue({ code: 'custom', message })
    }
    if (a.action === 'create') need(a.tab_ids !== undefined && a.group_id === undefined, 'create needs tab_ids and no group_id')
    if (a.action === 'add') need(a.tab_ids !== undefined && a.group_id !== undefined, 'add needs tab_ids and group_id')
    if (a.action === 'update') need(a.group_id !== undefined && a.tab_ids === undefined, 'update needs group_id and no tab_ids')
    if (a.action === 'ungroup') need(a.tab_ids !== undefined, 'ungroup needs tab_ids')
  })

export function asArgs<S extends z.ZodType>(schema: S) {
  return {
    parse: (input: unknown): z.output<S> => schema.parse(input),
    toJSONSchema: () => z.toJSONSchema(schema) as Record<string, unknown>,
  }
}
