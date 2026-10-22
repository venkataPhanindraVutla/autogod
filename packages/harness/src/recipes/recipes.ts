import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { createId, createLogger, type Logger } from '@omnis/shared'
import { z } from 'zod'
import { parseGraph, type ReplanHook, type TaskGraph, type TaskNode } from '../executor/index.js'
import type { ModelGateway } from '../gateway/index.js'
import { embedText } from '../retriever/embed.js'
import { createMemoryVectorStore, type VectorStore } from '../retriever/store.js'
import type { TaintSnapshot } from '../taint/index.js'
import { RecipeError } from './errors.js'
import { contractHash, type LiveCapability } from './hash.js'
import { fill, parameterize, type ParamValues, type RecipeParam } from './parameterize.js'
import { openRecipeStore, type Recipe } from './store.js'

/** The only model alias this folder asks for besides the retriever's `embed`. */
const EXTRACT_ALIAS = 'fast'
const DEFAULT_THRESHOLD = 0.82
const NEAREST = 8
const MAX_EXAMPLES = 5

export interface RecipesOptions {
  /** Per-user runtime directory. The database is `<dir>/recipes.sqlite`. */
  dir: string
  gateway: ModelGateway
  /** Embedding index. Default: in-process cosine store, rebuilt lazily from the database. */
  vectors?: VectorStore
  /** Live capability contracts (the launcher's listing). Called on every record and every replay. */
  listCapabilities: () => readonly LiveCapability[] | Promise<readonly LiveCapability[]>
  /** Live app versions, if known. Compared only for apps the recipe recorded. */
  appVersions?: () => Readonly<Record<string, string>> | Promise<Readonly<Record<string, string>>>
  /** Cosine score a request example must reach. Default 0.82. */
  threshold?: number
  now?: () => Date
  log?: Logger
}

/** What the runtime tells the recorder about the finished run. */
export interface RecordRun {
  status: string
  replanCount: number
  outcomes: ReadonlyArray<{ nodeId: string; status: string }>
}

export interface RecordInput {
  /** Recipe name; recording the same name again adds a version. */
  name: string
  /** The user's request text that produced the graph. */
  request: string
  graph: unknown
  run: RecordRun
  /** `store.loadTaint(taskId)` from the executor's checkpoint store. */
  taint?: readonly TaintSnapshot[]
  appVersions?: Readonly<Record<string, string>>
}

export interface BeforePlanRequest {
  intent: string
  signal?: AbortSignal
}

/** A recipe match. `graph` is a normal TaskGraph: run it through runGraph, which owns policy, taint and confirmations. */
export interface RecipeReplay {
  graph: TaskGraph
  recipe: { id: string; name: string; version: number }
  params: ParamValues
}

export interface Recipes {
  /** Returns a replayable graph, or null to plan as usual. Never throws for a missing or drifted recipe. */
  beforePlan(request: BeforePlanRequest): Promise<RecipeReplay | null>
  /**
   * Replays a recipe by id (trigger targets), with no request text and no model call. The id may name an older
   * version; the newest version of that name is replayed. Parameters the caller leaves out take the values
   * recorded with the recipe. Throws RecipeError when the recipe is missing, stale or has drifted (and marks
   * a drifted one stale): a scheduled run must fail visibly, not fall back to guessing.
   */
  run(id: string, params?: ParamValues): Promise<RecipeReplay>
  /** Opt-in "save as recipe". Throws RecipeError when the run or the graph must not be stored. */
  record(input: RecordInput): Promise<Recipe>
  /** Wraps the runtime's replan hook: a postcondition or precondition failure marks the recipe stale, then the hook plans. */
  wrapReplan(replay: RecipeReplay, replan: ReplanHook): ReplanHook
  /** For a replay that failed without reaching a replan hook. */
  markStale(recipeId: string, reason: string): void
  history(name: string): Recipe[]
  close(): void
}

function copyCapability(capability: Capability): Capability {
  return CapabilitySchema.parse(structuredClone(capability))
}

const ExtractSchema = z.object({ params: z.record(z.string(), z.unknown()) })

function numberInText(request: string, value: number): boolean {
  const text = String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\w.])${text}(?![\\w.])`).test(request)
}

/** Model output is data: a value must be of the declared type and appear in the request, or there is no match. */
function checkExtracted(params: readonly RecipeParam[], output: unknown, request: string): ParamValues | null {
  const parsed = ExtractSchema.safeParse(output)
  if (!parsed.success) return null
  const values: Record<string, string | number> = {}
  for (const param of params) {
    const given = parsed.data.params[param.name]
    if (param.type === 'string') {
      if (typeof given !== 'string' || given.trim().length === 0 || !request.includes(given)) return null
    } else if (typeof given !== 'number' || !Number.isFinite(given) || !numberInText(request, given)) {
      return null
    }
    values[param.name] = given
  }
  return values
}

export function createRecipes(options: RecipesOptions): Recipes {
  const store = openRecipeStore(options.dir, () => createId('recipe'))
  const vectors = options.vectors ?? createMemoryVectorStore()
  const threshold = options.threshold ?? DEFAULT_THRESHOLD
  const now = options.now ?? (() => new Date())
  const log = options.log ?? createLogger()
  const indexed = new Set<string>()

  async function live(): Promise<Map<string, LiveCapability>> {
    const map = new Map<string, LiveCapability>()
    for (const item of await options.listCapabilities()) map.set(item.capability.id, item)
    return map
  }

  function stale(recipe: Recipe, reason: string): void {
    store.markStale(recipe.id, reason, now().toISOString())
    log.info('recipes.stale', { recipe: recipe.name, version: recipe.version, reason })
  }

  async function syncIndex(signal?: AbortSignal): Promise<void> {
    for (const recipe of store.latestOfEach()) {
      if (recipe.status === 'stale') continue
      for (let i = 0; i < recipe.requestExamples.length; i += 1) {
        const id = `${recipe.id}#${i}`
        if (indexed.has(id)) continue
        const vector = await embedText(options.gateway, recipe.requestExamples[i] ?? '', signal)
        await vectors.upsert({ id, vector })
        indexed.add(id)
      }
    }
  }

  async function drift(recipe: Recipe, capabilities: Map<string, LiveCapability>): Promise<string | null> {
    for (const [id, hash] of Object.entries(recipe.contracts)) {
      const current = capabilities.get(id)
      if (!current) return `capability ${id} is no longer offered`
      if (contractHash(current) !== hash) return `contract of ${id} changed`
    }
    if (Object.keys(recipe.appVersions).length > 0 && options.appVersions) {
      const versions = await options.appVersions()
      for (const [app, version] of Object.entries(recipe.appVersions)) {
        const now = versions[app]
        if (now !== undefined && now !== version) return `app ${app} changed version`
      }
    }
    return null
  }

  async function extract(recipe: Recipe, request: string, signal?: AbortSignal): Promise<ParamValues | null> {
    if (recipe.params.length === 0) return {}
    const completion = await options.gateway.complete(
      EXTRACT_ALIAS,
      {
        task: 'extract recipe parameters from the request; copy values verbatim from the request',
        request,
        params: recipe.params.map((param) => ({ name: param.name, type: param.type, example: param.example })),
        json_schema: {
          type: 'object',
          additionalProperties: false,
          required: ['params'],
          properties: {
            params: {
              type: 'object',
              additionalProperties: false,
              required: recipe.params.map((param) => param.name),
              properties: Object.fromEntries(recipe.params.map((param) => [param.name, { type: param.type }])),
            },
          },
        },
      },
      { signal },
    )
    return checkExtracted(recipe.params, completion.output, request)
  }

  function build(recipe: Recipe, values: ParamValues, capabilities: Map<string, LiveCapability>): TaskGraph {
    const nodes = recipe.template.nodes.map((node): TaskNode => {
      const current = capabilities.get(node.capability_id)
      if (!current) throw new RecipeError('E_UNSUPPORTED', 'capability is not offered')
      const check = (c: { field: string; equals?: unknown } | undefined) =>
        c ? { field: c.field, equals: fill(c.equals, recipe.params, values) } : undefined
      const pre = check(node.precondition)
      const post = check(node.postcondition)
      const out: Record<string, unknown> = {
        id: node.id,
        // Live contract, whose hash equals the recorded one: tier and escalations are never the recipe's to set.
        capability: copyCapability(current.capability),
        args: fill(node.args, recipe.params, values),
        depends_on: [...node.depends_on],
      }
      if (node.risk_tier !== undefined) out.risk_tier = node.risk_tier
      if (node.rung_preference !== undefined) out.rung_preference = node.rung_preference
      if (pre) out.precondition = pre
      if (post) out.postcondition = post
      if (node.rollback !== undefined) out.rollback = node.rollback
      return out as unknown as TaskNode
    })
    return parseGraph({ nodes })
  }

  async function tryBeforePlan(request: BeforePlanRequest): Promise<RecipeReplay | null> {
    const intent = request.intent.trim()
    if (intent.length === 0) return null
    await syncIndex(request.signal)
    const vector = await embedText(options.gateway, intent, request.signal)
    const hits = await vectors.nearest(vector, NEAREST)
    let recipe: Recipe | undefined
    for (const hit of hits) {
      if (hit.score < threshold) break
      const id = hit.id.slice(0, hit.id.lastIndexOf('#'))
      const found = store.get(id)
      // Only the latest version of a name, and never a stale one.
      if (!found || found.status === 'stale' || store.latest(found.name)?.id !== found.id) continue
      recipe = found
      break
    }
    if (!recipe) return null
    const capabilities = await live()
    const reason = await drift(recipe, capabilities)
    if (reason) {
      stale(recipe, reason)
      return null
    }
    const values = await extract(recipe, intent, request.signal)
    if (!values) return null
    let graph: TaskGraph
    try {
      graph = build(recipe, values, capabilities)
    } catch (error) {
      if (error instanceof RecipeError) return null
      throw error
    }
    log.info('recipes.replay', { recipe: recipe.name, version: recipe.version })
    return { graph, recipe: { id: recipe.id, name: recipe.name, version: recipe.version }, params: values }
  }

  function valuesFor(recipe: Recipe, given: ParamValues): ParamValues {
    const values: Record<string, string | number> = {}
    for (const param of recipe.params) {
      const value = given[param.name] ?? param.example
      const typed = param.type === 'string' ? typeof value === 'string' && value.trim().length > 0 : typeof value === 'number' && Number.isFinite(value)
      if (!typed) throw new RecipeError('E_UNSUPPORTED', 'a recipe parameter has the wrong type')
      values[param.name] = value
    }
    return values
  }

  return {
    async run(id, params = {}) {
      const found = store.get(id)
      if (!found) throw new RecipeError('E_UNSUPPORTED', 'the recipe does not exist')
      const recipe = store.latest(found.name) ?? found
      if (recipe.status === 'stale') throw new RecipeError('E_UNSUPPORTED', 'the recipe is stale')
      const capabilities = await live()
      const reason = await drift(recipe, capabilities)
      if (reason) {
        stale(recipe, reason)
        throw new RecipeError('E_UNSUPPORTED', 'the recipe no longer matches the tools and was marked stale')
      }
      const values = valuesFor(recipe, params)
      const graph = build(recipe, values, capabilities)
      log.info('recipes.run', { recipe: recipe.name, version: recipe.version })
      return { graph, recipe: { id: recipe.id, name: recipe.name, version: recipe.version }, params: values }
    },

    async beforePlan(request) {
      try {
        return await tryBeforePlan(request)
      } catch (error) {
        if (request.signal?.aborted) throw error
        // A recipe problem must not stop the task: the planner still runs. The cause is logged, not hidden.
        log.error('recipes.match.failed', { error: error instanceof Error ? error.name : 'unknown' })
        return null
      }
    },

    async record(input) {
      if (input.name.trim().length === 0 || input.request.trim().length === 0) {
        throw new RecipeError('E_UNSUPPORTED', 'a recipe needs a name and the request text')
      }
      const graph = parseGraph(input.graph)
      const run = input.run
      if (run.status !== 'succeeded' || run.replanCount !== 0) {
        throw new RecipeError('E_DENIED', 'only a run that succeeded without re-planning can be recorded')
      }
      for (const node of graph.nodes) {
        const outcome = run.outcomes.find((item) => item.nodeId === node.id)
        if (outcome?.status !== 'succeeded') {
          throw new RecipeError('E_DENIED', 'every node must have succeeded before recording')
        }
        // Without a read-back the recipe could never notice drift on a mutation.
        if (node.capability.tier >= 1 && !node.postcondition) {
          throw new RecipeError('E_DENIED', 'a mutation node needs a verified postcondition to be recorded')
        }
      }
      const capabilities = await live()
      const contracts: Record<string, string> = {}
      for (const node of graph.nodes) {
        const current = capabilities.get(node.capability.id)
        if (!current) throw new RecipeError('E_UNSUPPORTED', 'capability is not offered by a running server')
        contracts[node.capability.id] = contractHash(current)
      }
      const { template, params } = parameterize(graph, input.request, input.taint ?? [])
      const previous = store.latest(input.name)
      const examples = [input.request, ...(previous?.requestExamples ?? [])]
      const requestExamples = [...new Set(examples)].slice(0, MAX_EXAMPLES)
      const appVersions = { ...(input.appVersions ?? (options.appVersions ? await options.appVersions() : {})) }
      return store.insert({
        name: input.name,
        requestExamples,
        template,
        params,
        contracts,
        appVersions,
        createdAt: now().toISOString(),
      })
    },

    wrapReplan(replay, replan) {
      return async (request) => {
        if (request.reason === 'postcondition' || request.reason === 'precondition') {
          const found = store.get(replay.recipe.id)
          if (found && found.status !== 'stale') stale(found, `${request.reason} failed at node ${request.failedNodeId}`)
        }
        return replan(request)
      }
    },

    markStale(recipeId, reason) {
      const found = store.get(recipeId)
      if (found && found.status !== 'stale') stale(found, reason)
    },

    history: (name) => store.history(name),
    close: () => store.close(),
  }
}
