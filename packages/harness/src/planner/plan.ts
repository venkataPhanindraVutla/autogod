/**
 * Intent router and planner (ARCHITECTURE §4.1).
 * The reason model selects capability ids. The tier on each node is the
 * catalog capability's tier, copied unchanged. Policy is the only place a
 * tier is raised. A model-supplied tier or risk_tier is rejected so it
 * cannot lower one either.
 */
import {
  CapabilitySchema,
  RUNGS,
  RungSchema,
  type Capability,
  type ErrorCode,
} from '@omnis/capability-spec'
import { z } from 'zod'
import type { ModelGateway } from '../gateway/index.js'
import { CheckSchema, parseGraph, type TaskGraph, type TaskNode } from '../executor/graph.js'

const TIER_KEYS = ['risk_tier', 'tier', 'capability'] as const

export class PlannerError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'PlannerError'
    this.code = code
  }
}

export interface PlanRequest {
  intent: string
  capabilities: readonly Capability[]
  descriptions?: Readonly<Record<string, string>>
  signal?: AbortSignal
}

export type RouteResult =
  | { kind: 'direct'; graph: TaskGraph }
  | { kind: 'clarify'; question: string }
  | { kind: 'graph'; graph: TaskGraph }

const checkJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['field', 'equals'],
  properties: {
    field: { type: 'string', minLength: 1 },
    equals: {},
  },
} as const

const nodeJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'capability_id'],
  properties: {
    id: { type: 'string', minLength: 1 },
    capability_id: { type: 'string', minLength: 1 },
    args: { type: 'object' },
    depends_on: { type: 'array', items: { type: 'string', minLength: 1 } },
    rung_preference: { type: 'string', enum: [...RUNGS] },
    precondition: checkJsonSchema,
    postcondition: checkJsonSchema,
    rollback: { type: 'string', minLength: 1 },
  },
} as const

const PLAN_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['nodes'],
  properties: {
    nodes: { type: 'array', items: nodeJsonSchema },
  },
} as const

const ROUTE_JSON_SCHEMA = {
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'id', 'capability_id'],
      properties: {
        kind: { const: 'single' },
        id: { type: 'string', minLength: 1 },
        capability_id: { type: 'string', minLength: 1 },
        args: { type: 'object' },
        rung_preference: { type: 'string', enum: [...RUNGS] },
        precondition: checkJsonSchema,
        postcondition: checkJsonSchema,
        rollback: { type: 'string', minLength: 1 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'question'],
      properties: {
        kind: { const: 'ambiguous' },
        question: { type: 'string', minLength: 1 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        kind: { const: 'multi' },
      },
    },
  ],
} as const

const ModelNodeSchema = z.object({
  id: z.string().min(1),
  capability_id: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  depends_on: z.array(z.string().min(1)).default([]),
  rung_preference: RungSchema.optional(),
  precondition: CheckSchema.optional(),
  postcondition: CheckSchema.optional(),
  rollback: z.string().min(1).optional(),
})
type ModelNode = z.infer<typeof ModelNodeSchema>

const ModelGraphSchema = z.object({
  nodes: z.array(ModelNodeSchema),
})

const SingleRouteSchema = z.object({
  kind: z.literal('single'),
  id: z.string().min(1),
  capability_id: z.string().min(1),
  args: z.record(z.string(), z.unknown()).default({}),
  rung_preference: RungSchema.optional(),
  precondition: CheckSchema.optional(),
  postcondition: CheckSchema.optional(),
  rollback: z.string().min(1).optional(),
})
type SingleRoute = z.infer<typeof SingleRouteSchema>

const RouteModelSchema = z.discriminatedUnion('kind', [
  SingleRouteSchema,
  z.object({
    kind: z.literal('ambiguous'),
    question: z.string().trim().min(1),
  }),
  z.object({
    kind: z.literal('multi'),
  }),
])

interface Prepared {
  intent: string
  catalog: Map<string, Capability>
  promptCapabilities: Array<{ id: string; description?: string }>
}

function unsupported(explanation: string): PlannerError {
  return new PlannerError('E_UNSUPPORTED', explanation)
}

function structuredRecord(output: unknown): Record<string, unknown> {
  // Free text is not JSON.parsed. Structured output is an object or it is rejected.
  if (typeof output !== 'object' || output === null || Array.isArray(output)) {
    throw unsupported('model output was not a structured object')
  }
  return output as Record<string, unknown>
}

function assertNoTierPick(node: unknown): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) {
    throw unsupported('model output was not a structured graph')
  }
  for (const key of TIER_KEYS) {
    if (Object.prototype.hasOwnProperty.call(node, key)) {
      throw unsupported('the planner does not set a tier')
    }
  }
}

function copyCapability(capability: Capability): Capability {
  const copy = {
    id: capability.id,
    tier: capability.tier,
    rungs: [...capability.rungs],
    dry_run: capability.dry_run,
    ...(capability.idempotency_key !== undefined ? { idempotency_key: capability.idempotency_key } : {}),
    tier_escalation: capability.tier_escalation.map((rule) => ({
      trigger: rule.trigger,
      raise_to: rule.raise_to,
    })),
  }
  const parsed = CapabilitySchema.safeParse(copy)
  if (!parsed.success) throw unsupported('capability catalog does not match the contract')
  return parsed.data
}

function readDescriptions(value: unknown): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined
  const parsed = z.record(z.string(), z.string().trim().min(1)).safeParse(value)
  if (!parsed.success) throw unsupported('capability description is not text')
  return parsed.data
}

function prepare(request: PlanRequest): Prepared {
  const intent = z.string().trim().min(1).safeParse(request.intent)
  if (!intent.success) throw unsupported('intent is empty')
  if (!Array.isArray(request.capabilities)) {
    throw unsupported('capability catalog does not match the contract')
  }
  const descriptions = readDescriptions(request.descriptions)
  const catalog = new Map<string, Capability>()
  const promptCapabilities: Prepared['promptCapabilities'] = []
  for (const raw of request.capabilities) {
    const parsed = CapabilitySchema.safeParse(raw)
    if (!parsed.success) throw unsupported('capability catalog does not match the contract')
    if (catalog.has(parsed.data.id)) throw unsupported('duplicate capability id in the catalog')
    const capability = copyCapability(parsed.data)
    catalog.set(capability.id, capability)
    const description = descriptions?.[capability.id]
    promptCapabilities.push(description === undefined ? { id: capability.id } : { id: capability.id, description })
  }
  return { intent: intent.data, catalog, promptCapabilities }
}

function assignOptionals(
  node: TaskNode,
  extras: Pick<ModelNode, 'rung_preference' | 'precondition' | 'postcondition' | 'rollback'>,
): TaskNode {
  if (extras.rung_preference !== undefined) node.rung_preference = extras.rung_preference
  if (extras.precondition !== undefined) node.precondition = extras.precondition
  if (extras.postcondition !== undefined) node.postcondition = extras.postcondition
  if (extras.rollback !== undefined) node.rollback = extras.rollback
  return node
}

function nodeFrom(
  id: string,
  capabilityId: string,
  args: Record<string, unknown>,
  dependsOn: readonly string[],
  catalog: Map<string, Capability>,
): TaskNode {
  const capability = catalog.get(capabilityId)
  if (!capability) throw unsupported('capability is not in the surfaced catalog')
  return {
    id,
    capability: copyCapability(capability),
    args,
    depends_on: [...dependsOn],
  }
}

function bindGraph(model: { nodes: ModelNode[] }, catalog: Map<string, Capability>): TaskGraph {
  const nodes = model.nodes.map((modelNode) =>
    assignOptionals(
      nodeFrom(modelNode.id, modelNode.capability_id, modelNode.args, modelNode.depends_on, catalog),
      modelNode,
    ),
  )
  return parseGraph({ nodes })
}

function directGraph(route: SingleRoute, catalog: Map<string, Capability>): TaskGraph {
  const node = assignOptionals(nodeFrom(route.id, route.capability_id, route.args, [], catalog), route)
  return parseGraph({ nodes: [node] })
}

function readModelGraph(output: unknown): { nodes: ModelNode[] } {
  const record = structuredRecord(output)
  if (Array.isArray(record.nodes)) {
    for (const node of record.nodes) assertNoTierPick(node)
  }
  const parsed = ModelGraphSchema.safeParse(record)
  if (!parsed.success) throw unsupported('model output was not a structured graph')
  return parsed.data
}

function readRoute(output: unknown): z.infer<typeof RouteModelSchema> {
  const record = structuredRecord(output)
  assertNoTierPick(record)
  if (record.kind === 'single' && ('nodes' in record || 'depends_on' in record)) {
    throw unsupported('a single-step route does not carry a graph')
  }
  if (record.kind === 'ambiguous' && 'nodes' in record) {
    throw unsupported('a clarifying question does not carry a graph')
  }
  const parsed = RouteModelSchema.safeParse(record)
  if (!parsed.success) throw unsupported('model output was not a structured route')
  return parsed.data
}

async function planPrepared(prepared: Prepared, gateway: ModelGateway, signal?: AbortSignal): Promise<TaskGraph> {
  if (prepared.catalog.size === 0) throw unsupported('capability catalog is empty')
  const completion = await gateway.complete(
    'reason',
    {
      task: 'emit a task graph',
      intent: prepared.intent,
      capabilities: prepared.promptCapabilities,
      json_schema: PLAN_JSON_SCHEMA,
    },
    { signal },
  )
  return bindGraph(readModelGraph(completion.output), prepared.catalog)
}

export async function planGraph(request: PlanRequest, gateway: ModelGateway): Promise<TaskGraph> {
  return planPrepared(prepare(request), gateway, request.signal)
}

export async function routeIntent(request: PlanRequest, gateway: ModelGateway): Promise<RouteResult> {
  const prepared = prepare(request)
  const completion = await gateway.complete(
    'fast',
    {
      task: 'route an intent',
      intent: prepared.intent,
      capabilities: prepared.promptCapabilities,
      json_schema: ROUTE_JSON_SCHEMA,
    },
    { signal: request.signal },
  )
  const route = readRoute(completion.output)
  if (route.kind === 'ambiguous') return { kind: 'clarify', question: route.question }
  // Single-step skips reason. Tier is not consulted; policy tiers the node.
  if (route.kind === 'single') return { kind: 'direct', graph: directGraph(route, prepared.catalog) }
  return { kind: 'graph', graph: await planPrepared(prepared, gateway, request.signal) }
}
