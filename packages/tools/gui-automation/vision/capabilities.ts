import { defineCapability } from '@omnis/capability-spec'
import { z } from 'zod'

const coordinate = z.number().int().min(0).max(100_000)

export const ScreenshotArgsSchema = z.object({})
export const ClickArgsSchema = z.object({ x: coordinate, y: coordinate })
export const TypeArgsSchema = z.object({ text: z.string().min(1).max(4_000) })
export const KeyArgsSchema = z.object({ chord: z.string().regex(/^[A-Za-z0-9]+(\+[A-Za-z0-9]+){0,4}$/) })
export const ScrollArgsSchema = z.object({
  dx: z.number().int().min(-5_000).max(5_000).optional(),
  dy: z.number().int().min(-5_000).max(5_000),
})

const T5 = ['T5'] as const

/** The executor raises a T5 attempt one tier (ARCHITECTURE section 3). These are the base tiers. */
export const screenshotCapability = defineCapability({
  id: 'gui.vision.screenshot',
  tier: 0,
  rungs: T5,
  args: ScreenshotArgsSchema,
  dry_run: false,
  tier_escalation: [],
})

export const clickCapability = defineCapability({
  id: 'gui.vision.click',
  tier: 2,
  rungs: T5,
  args: ClickArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.vision.click',
  tier_escalation: [],
})

export const typeCapability = defineCapability({
  id: 'gui.vision.type',
  tier: 2,
  rungs: T5,
  args: TypeArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.vision.type',
  tier_escalation: [],
})

export const keyCapability = defineCapability({
  id: 'gui.vision.key',
  tier: 2,
  rungs: T5,
  args: KeyArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.vision.key',
  tier_escalation: [],
})

export const scrollCapability = defineCapability({
  id: 'gui.vision.scroll',
  tier: 1,
  rungs: T5,
  args: ScrollArgsSchema,
  dry_run: true,
  idempotency_key: 'gui.vision.scroll',
  tier_escalation: [],
})

export const visionCapabilities = [
  screenshotCapability,
  clickCapability,
  typeCapability,
  keyCapability,
  scrollCapability,
] as const
