import { defineCapability } from '@omnis/capability-spec'
import { z } from 'zod'

/** `pid:i.j.k`, a child-index path. The model never invents one; it copies a find result. */
export const ElementRefSchema = z.string().regex(/^\d{1,10}:[0-9.]*$/)

export const FindArgsSchema = z
  .object({
    app: z.string().regex(/^[A-Za-z0-9.-]{1,200}$/),
    role: z.string().regex(/^AX[A-Za-z]{1,40}$/).optional(),
    title: z.string().min(1).max(200).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .refine((args) => args.role !== undefined || args.title !== undefined, 'role or title is required')

export const RefArgsSchema = z.object({ ref: ElementRefSchema })
export const SetValueArgsSchema = z.object({ ref: ElementRefSchema, value: z.string().max(10_000) })

const T4 = ['T4'] as const

export const findCapability = defineCapability({
  id: 'gui.ax.find',
  tier: 0,
  rungs: T4,
  args: FindArgsSchema,
  dry_run: false,
  tier_escalation: [],
})

export const readValueCapability = defineCapability({
  id: 'gui.ax.read_value',
  tier: 0,
  rungs: T4,
  args: RefArgsSchema,
  dry_run: false,
  tier_escalation: [],
})

export const pressCapability = defineCapability({
  id: 'gui.ax.press',
  tier: 2,
  rungs: T4,
  args: RefArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.ax.press',
  tier_escalation: [],
})

export const setValueCapability = defineCapability({
  id: 'gui.ax.set_value',
  tier: 2,
  rungs: T4,
  args: SetValueArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.ax.set_value',
  tier_escalation: [],
})

export const axCapabilities = [findCapability, readValueCapability, pressCapability, setValueCapability] as const
