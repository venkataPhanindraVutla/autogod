/**
 * Turns a run graph into a template. A literal that the user's request text
 * contains becomes a typed param. A literal that matches untrusted content
 * (T-016) and is not in the request is never stored: recording is refused.
 * Secrets never become constants; only `{{cred:...}}` references stay.
 */
import { CapabilitySchema } from '@omnis/capability-spec'
import { redact } from '@omnis/shared'
import { z } from 'zod'
import type { TaskGraph } from '../executor/index.js'
import { createTaintTracker, type TaintSnapshot } from '../taint/index.js'
import { RecipeError } from './errors.js'

export const PARAM_KEY = '$param'
const CRED_REF = /^\{\{cred:[^{}]+\}\}$/
const SENSITIVE_KEY =
  /^(password|passwd|secret|token|api_key|apikey|authorization|screenshot|file_body|filebody|image_base64|credentials)$/i

export const ParamSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]*$/),
  type: z.enum(['string', 'number']),
  /** The value the user typed when the recipe was recorded. Never tainted, never a secret. */
  example: z.union([z.string(), z.number()]),
})
export type RecipeParam = z.infer<typeof ParamSchema>

export const TemplateNodeSchema = z.object({
  id: z.string().min(1),
  capability_id: z.string().min(1),
  args: z.record(z.string(), z.unknown()),
  depends_on: z.array(z.string()),
  risk_tier: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).optional(),
  rung_preference: z.string().optional(),
  precondition: z.object({ field: z.string(), equals: z.unknown() }).optional(),
  postcondition: z.object({ field: z.string(), equals: z.unknown() }).optional(),
  rollback: z.string().optional(),
})
export type TemplateNode = z.infer<typeof TemplateNodeSchema>

export interface Template {
  nodes: TemplateNode[]
}

function isMarker(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, PARAM_KEY)
}

function numberToken(request: string, value: number): boolean {
  const text = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w.])${text}(?![\\w.])`).test(request)
}

const PROBE = CapabilitySchema.parse({
  id: 'recipes.probe.leaf',
  tier: 3,
  rungs: ['T0'],
  dry_run: true,
  idempotency_key: 'recipes.probe.leaf:once',
  tier_escalation: [],
})

export function parameterize(
  graph: TaskGraph,
  request: string,
  taint: readonly TaintSnapshot[],
): { template: Template; params: RecipeParam[] } {
  const tracker = createTaintTracker({ fragments: true })
  tracker.restore(taint)
  const isTainted = (leaf: string): boolean =>
    tracker.assess({ node: { id: 'probe', capability: PROBE, args: { value: leaf } } }).tainted

  const params: RecipeParam[] = []
  const byValue = new Map<string, RecipeParam>()
  const taken = new Set<string>()

  function paramFor(type: 'string' | 'number', value: string | number, hint: string): { [PARAM_KEY]: string } {
    const key = `${type}:${String(value)}`
    const existing = byValue.get(key)
    if (existing) return { [PARAM_KEY]: existing.name }
    const base = hint.toLowerCase().replace(/[^a-z0-9_]/g, '_').replace(/^[^a-z]+/, '') || 'value'
    let name = base
    for (let n = 2; taken.has(name); n += 1) name = `${base}_${n}`
    taken.add(name)
    const param: RecipeParam = { name, type, example: value }
    params.push(param)
    byValue.set(key, param)
    return { [PARAM_KEY]: name }
  }

  function leaf(value: string | number, hint: string): unknown {
    if (typeof value === 'string') {
      if (CRED_REF.test(value)) return value
      if (redact(value) !== value) throw new RecipeError('E_DENIED', 'a secret cannot be recorded in a recipe')
      const inRequest = value.trim().length >= 2 && request.includes(value)
      if (inRequest) return paramFor('string', value, hint)
      if (isTainted(value)) {
        throw new RecipeError('E_DENIED', 'a value from untrusted content cannot become a recipe constant')
      }
      return value
    }
    if (!Number.isFinite(value)) return value
    if (numberToken(request, value)) return paramFor('number', value, hint)
    if (isTainted(String(value))) {
      throw new RecipeError('E_DENIED', 'a value from untrusted content cannot become a recipe constant')
    }
    return value
  }

  function walk(value: unknown, hint: string): unknown {
    if (typeof value === 'string' || typeof value === 'number') return leaf(value, hint)
    if (Array.isArray(value)) return value.map((item) => walk(item, hint))
    if (value !== null && typeof value === 'object') {
      if (isMarker(value)) throw new RecipeError('E_UNSUPPORTED', 'an argument collides with the recipe param marker')
      const out: Record<string, unknown> = {}
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_KEY.test(key) && !(typeof inner === 'string' && CRED_REF.test(inner))) {
          throw new RecipeError('E_DENIED', 'a secret cannot be recorded in a recipe')
        }
        out[key] = walk(inner, key)
      }
      return out
    }
    return value
  }

  const nodes: TemplateNode[] = graph.nodes.map((node) => {
    const args = walk(node.args, 'value') as Record<string, unknown>
    const check = (c: { field: string; equals?: unknown } | undefined) =>
      c ? { field: c.field, equals: walk(c.equals, c.field) } : undefined
    const pre = check(node.precondition)
    const post = check(node.postcondition)
    return {
      id: node.id,
      capability_id: node.capability.id,
      args,
      depends_on: [...node.depends_on],
      ...(node.risk_tier !== undefined ? { risk_tier: node.risk_tier } : {}),
      ...(node.rung_preference !== undefined ? { rung_preference: node.rung_preference } : {}),
      ...(pre ? { precondition: pre } : {}),
      ...(post ? { postcondition: post } : {}),
      ...(node.rollback !== undefined ? { rollback: node.rollback } : {}),
    }
  })
  return { template: { nodes }, params }
}

export type ParamValues = Readonly<Record<string, string | number>>

/** Substitutes filled params. A marker without a value, or of the wrong type, throws. */
export function fill(value: unknown, params: readonly RecipeParam[], values: ParamValues): unknown {
  if (Array.isArray(value)) return value.map((item) => fill(item, params, values))
  if (value !== null && typeof value === 'object') {
    if (isMarker(value)) {
      const name = (value as Record<string, unknown>)[PARAM_KEY]
      const param = params.find((item) => item.name === name)
      const given = typeof name === 'string' ? values[name] : undefined
      if (!param || given === undefined || typeof given !== param.type) {
        throw new RecipeError('E_UNSUPPORTED', 'a recipe param is missing or has the wrong type')
      }
      return given
    }
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) out[key] = fill(inner, params, values)
    return out
  }
  return value
}
