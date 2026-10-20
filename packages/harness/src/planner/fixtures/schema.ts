/**
 * Golden intent → graph fixtures. Routes are the four router questions in
 * ARCHITECTURE §4.1. Graph shape is not restated here: `parseGraph` is the check.
 */
import type { TaskGraph } from '../../executor/graph.js'
import { z } from 'zod'

const idAndIntent = {
  id: z.string().min(1),
  intent: z.string().min(1),
}

export const GoldenFixtureSchema = z.discriminatedUnion('route', [
  z.object({
    ...idAndIntent,
    route: z.literal('single_step'),
    /** Direct tool call. Only this route skips the planner. */
    bypassesPlanner: z.literal(true),
    graph: z.unknown(),
  }),
  z.object({
    ...idAndIntent,
    route: z.literal('ambiguous'),
    bypassesPlanner: z.literal(false),
    /** One question. A graph would be a plan, and this route does not plan. */
    question: z.string().min(1),
  }),
  z.object({
    ...idAndIntent,
    /**
     * §4.1 names unsafe and does not send it to the clarifying question.
     * The bypass is only the single low-risk branch, so the graph stays for
     * a later policy pass. This schema does not confirm or refuse.
     */
    route: z.literal('unsafe'),
    bypassesPlanner: z.literal(false),
    graph: z.unknown(),
  }),
  z.object({
    ...idAndIntent,
    route: z.literal('multi_step'),
    bypassesPlanner: z.literal(false),
    graph: z.unknown(),
  }),
])

type Envelope = z.infer<typeof GoldenFixtureSchema>

export type GoldenFixture =
  | Extract<Envelope, { route: 'ambiguous' }>
  | (Omit<Extract<Envelope, { route: 'single_step' }>, 'graph'> & { graph: TaskGraph })
  | (Omit<Extract<Envelope, { route: 'unsafe' }>, 'graph'> & { graph: TaskGraph })
  | (Omit<Extract<Envelope, { route: 'multi_step' }>, 'graph'> & { graph: TaskGraph })
