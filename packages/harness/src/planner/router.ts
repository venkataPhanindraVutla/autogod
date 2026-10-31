/**
 * Intent router (ARCHITECTURE §4.1). The fast alias classifies. This module
 * does not build a task graph and does not assign a tier. Unknown model fields
 * are rejected rather than stripped, so a dropped tier cannot look like a
 * policy decision (AGENTS.md).
 *
 * Single-step sets bypassPlanner. Ambiguous carries one question and does not
 * continue: §4.1 stops that branch at the question. Multi-step is the only
 * disposition §4.1 sends onward, so bypassPlanner is false and this function
 * still does not call the planner. Unsafe is flagged here. bypassPlanner is
 * omitted on that route: the brief requires the flag before planning and does
 * not say whether planning then continues.
 */
import type { ErrorCode } from '@omnis/capability-spec'
import type { ModelGateway } from '../gateway/index.js'
import { prompt } from '../prompts/index.js'
import { z } from 'zod'

/** Closed set from capability-spec. Explanations stay static so a bad model body cannot land in a log. */
export class RouterError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'RouterError'
    this.code = code
  }
}

const FAST_ALIAS = 'fast' as const

const IntentTextSchema = z.string().trim().min(1)

/**
 * What the model may emit. The router adds bypassPlanner and flagged after
 * this parse, so the model cannot clear the flag or keep a single-step intent
 * on the planner path.
 */
const ClassificationSchema = z.discriminatedUnion('disposition', [
  z.strictObject({
    disposition: z.literal('single_step').describe('One step.'),
  }),
  z.strictObject({
    disposition: z.literal('multi_step').describe('More than one step.'),
  }),
  z.strictObject({
    disposition: z.literal('ambiguous').describe('Ambiguous.'),
    question: z.string().trim().min(1).describe('The one clarifying question, as a single string.'),
  }),
  z.strictObject({
    disposition: z.literal('unsafe').describe('Unsafe.'),
  }),
])
type Classification = z.infer<typeof ClassificationSchema>

const CLASSIFICATION_JSON_SCHEMA = z.toJSONSchema(ClassificationSchema)

export const IntentRouteSchema = z.discriminatedUnion('disposition', [
  z.strictObject({
    disposition: z.literal('single_step'),
    bypassPlanner: z.literal(true),
  }),
  z.strictObject({
    disposition: z.literal('multi_step'),
    bypassPlanner: z.literal(false),
  }),
  z.strictObject({
    disposition: z.literal('ambiguous'),
    question: z.string().min(1),
    bypassPlanner: z.literal(true),
  }),
  z.strictObject({
    disposition: z.literal('unsafe'),
    flagged: z.literal(true),
  }),
])
export type IntentRoute = z.infer<typeof IntentRouteSchema>

function toRoute(classification: Classification): IntentRoute {
  switch (classification.disposition) {
    case 'single_step':
      return { disposition: 'single_step', bypassPlanner: true }
    case 'multi_step':
      return { disposition: 'multi_step', bypassPlanner: false }
    case 'ambiguous':
      return {
        disposition: 'ambiguous',
        question: classification.question,
        bypassPlanner: true,
      }
    case 'unsafe':
      return { disposition: 'unsafe', flagged: true }
  }
}

export async function classifyIntent(
  gateway: ModelGateway,
  intent: unknown,
  signal?: AbortSignal,
): Promise<IntentRoute> {
  if (signal?.aborted) {
    throw new RouterError('E_TIMEOUT', 'aborted before the intent classification')
  }
  const parsedIntent = IntentTextSchema.safeParse(intent)
  if (!parsedIntent.success) {
    throw new RouterError('E_UNSUPPORTED', 'an intent is not usable text')
  }
  const completion = await gateway.complete(
    FAST_ALIAS,
    { ...prompt('router_classify'), input: parsedIntent.data, schema: CLASSIFICATION_JSON_SCHEMA },
    { signal },
  )
  // A string is free text. Parsing it would accept a model that ignored the schema.
  if (typeof completion.output === 'string') {
    throw new RouterError('E_UNSUPPORTED', 'intent classification was not structured output')
  }
  const parsed = ClassificationSchema.safeParse(completion.output)
  if (!parsed.success) {
    throw new RouterError('E_UNSUPPORTED', 'intent classification did not match the router schema')
  }
  return IntentRouteSchema.parse(toRoute(parsed.data))
}
