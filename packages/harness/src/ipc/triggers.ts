/**
 * Trigger API (T-304): schemas for `trigger.*` methods and the `trigger.fired`
 * event. Lives in `ipc/` so apps import it from the one allowed entry. Every
 * object is strict. Creating, enabling, disabling and deleting a trigger is a
 * deliberate act: the method is `click` or `key`, so a voice attempt is
 * invalid params. Cancelling a pending fire only lowers risk, so voice may do it.
 */
import { z } from 'zod'

const Id = z.string().min(1).max(100)
const At = z.string()

export const TRIGGER_KINDS = ['timer', 'calendar', 'fs', 'email'] as const
export const TriggerKindSchema = z.enum(TRIGGER_KINDS)
export type TriggerKind = z.infer<typeof TriggerKindSchema>

/** Deliberate-act methods. `voice` is deliberately absent. */
export const TriggerMethodSchema = z.enum(['click', 'key'])

export const TimerConfigSchema = z
  .strictObject({
    kind: z.literal('timer'),
    /** One-shot: an ISO timestamp with an offset. */
    at: z.iso.datetime({ offset: true }).optional(),
    /** Five fields (minute hour day-of-month month day-of-week), local time. Supports `*`, lists, ranges and steps. */
    cron: z.string().trim().min(1).max(100).optional(),
  })
  .refine((config) => (config.at === undefined) !== (config.cron === undefined), 'a timer needs exactly one of at and cron')

export const CalendarConfigSchema = z.strictObject({
  kind: z.literal('calendar'),
  minutes_before: z.number().int().min(1).max(1440),
  /** Only this calendar event. Required when the target can join a meeting (armed consent is per meeting). */
  event_id: z.string().min(1).max(200).optional(),
  poll_seconds: z.number().int().min(30).max(3600).default(60),
})

export const FsConfigSchema = z.strictObject({
  kind: z.literal('fs'),
  /** Must lie under a granted root. */
  root: z.string().min(1).max(4096),
  debounce_ms: z.number().int().min(50).max(60_000).default(1000),
})

export const EmailConfigSchema = z.strictObject({
  kind: z.literal('email'),
  connector: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  query: z.string().min(1).max(1000),
  /** Bounded polling: never faster than once a minute. */
  poll_seconds: z.number().int().min(60).max(3600).default(300),
})

export const TriggerConfigSchema = z.union([TimerConfigSchema, CalendarConfigSchema, FsConfigSchema, EmailConfigSchema])
export type TriggerConfig = z.infer<typeof TriggerConfigSchema>

/** What a fire starts. Both are written by the user when creating the trigger; event payloads never end up here. */
export const TriggerTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('recipe'), recipe_id: z.string().min(1).max(200), request: z.string().trim().min(1).max(2000), joins_meeting: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('text'), text: z.string().trim().min(1).max(2000), joins_meeting: z.boolean().optional() }),
])
export type TriggerTarget = z.infer<typeof TriggerTargetSchema>

export const TriggerViewSchema = z.strictObject({
  id: Id,
  name: z.string().max(100),
  kind: TriggerKindSchema,
  config: TriggerConfigSchema,
  target: TriggerTargetSchema,
  enabled: z.boolean(),
  created_at: At,
  last_fired_at: At.nullable(),
})
export type TriggerView = z.infer<typeof TriggerViewSchema>

export const TriggerCreateParamsSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  config: TriggerConfigSchema,
  target: TriggerTargetSchema,
  method: TriggerMethodSchema,
})
export const TriggerIdParamsSchema = z.strictObject({ id: Id, method: TriggerMethodSchema })
export const TriggerListParamsSchema = z.strictObject({})
export const TriggerCancelFireParamsSchema = z.strictObject({ fire_id: Id, method: z.enum(['click', 'key', 'voice']) })

export const TriggerResultSchema = z.strictObject({ trigger: TriggerViewSchema })
export const TriggerDeleteResultSchema = z.strictObject({ id: Id })
export const TriggerListResultSchema = z.strictObject({ triggers: z.array(TriggerViewSchema) })
export const TriggerCancelFireResultSchema = z.strictObject({ fire_id: Id, cancelled: z.boolean() })

export const TRIGGER_METHODS = {
  'trigger.create': { params: TriggerCreateParamsSchema, result: TriggerResultSchema },
  'trigger.enable': { params: TriggerIdParamsSchema, result: TriggerResultSchema },
  'trigger.disable': { params: TriggerIdParamsSchema, result: TriggerResultSchema },
  'trigger.delete': { params: TriggerIdParamsSchema, result: TriggerDeleteResultSchema },
  'trigger.list': { params: TriggerListParamsSchema, result: TriggerListResultSchema },
  'trigger.cancel_fire': { params: TriggerCancelFireParamsSchema, result: TriggerCancelFireResultSchema },
} as const

export const TRIGGER_FIRE_PHASES = ['announced', 'cancelled', 'started', 'skipped'] as const

/**
 * Emitted at every stage of a fire. It carries ids, counts and a fixed phase,
 * never event payload text (subjects, file names, titles are untrusted).
 */
export const TriggerFiredPayloadSchema = z.strictObject({
  trigger_id: Id,
  fire_id: Id,
  kind: TriggerKindSchema,
  name: z.string().max(100),
  phase: z.enum(TRIGGER_FIRE_PHASES),
  /** Milliseconds the user has to cancel; set on `announced`. */
  cancel_window_ms: z.number().int().min(0),
  /** When the window closes; set on `announced`. */
  deadline: At.nullable(),
  task_id: Id.nullable(),
  payload_count: z.number().int().min(0).max(1000),
  at: At,
})
export type TriggerFiredPayload = z.infer<typeof TriggerFiredPayloadSchema>

export const TriggerEventSchema = z.strictObject({ type: z.literal('trigger.fired'), payload: TriggerFiredPayloadSchema })
export type TriggerEvent = z.infer<typeof TriggerEventSchema>

export function parseTriggerEvent(event: { type: string; payload: unknown }): TriggerEvent | null {
  const parsed = TriggerEventSchema.safeParse(event)
  return parsed.success ? parsed.data : null
}
