import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { createLogger, type Logger } from '@omnis/shared'
import type { ModelGateway } from '../gateway/index.js'
import { z } from 'zod'
import {
  CORE_TOOLS,
  MAX_TOOLS_PER_TURN,
  SEARCH_TOOLS,
  SEMANTIC_SLOTS,
  type CoreToolId,
  type SearchToolsMeta,
} from './core.js'
import { EMBED_BATCH_SIZE, embedBatch, embedText } from './embed.js'
import { RetrieverError } from './errors.js'
import type { VectorHit, VectorStore } from './store.js'

const CatalogEntrySchema = z.object({
  capability: CapabilitySchema,
  description: z.string().trim().min(1),
})
type CatalogEntry = z.infer<typeof CatalogEntrySchema>

interface CatalogRecord {
  capability: Capability
  description: string
}

export interface RetrievedCapability {
  kind: 'capability'
  id: string
  description: string
  score: number
  capability: Capability
}

export interface SurfacedCoreTool {
  kind: 'core'
  id: CoreToolId
  description: string
}

export type SurfacedTool = SurfacedCoreTool | RetrievedCapability

export interface TurnRetrieval {
  /** Core tools first, then the nearest capabilities. Length is at most 15. */
  tools: SurfacedTool[]
  searchTools: SearchToolsMeta
}

export interface ToolRetriever {
  index(entries: readonly unknown[], options?: { signal?: AbortSignal }): Promise<void>
  retrieve(query: string, options?: { signal?: AbortSignal }): Promise<TurnRetrieval>
  searchTools(
    query: string,
    options?: { signal?: AbortSignal; limit?: number },
  ): Promise<RetrievedCapability[]>
}

function copyCapability(capability: Capability): Capability {
  return {
    ...capability,
    rungs: [...capability.rungs],
    tier_escalation: capability.tier_escalation.map((rule) => ({ ...rule })),
  }
}

function coreTools(): SurfacedCoreTool[] {
  return CORE_TOOLS.map((tool) => ({ kind: 'core', id: tool.id, description: tool.description }))
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
    return error.code
  }
  return 'E_UNSUPPORTED'
}

function parseQuery(query: string): string {
  const parsed = z.string().trim().min(1).safeParse(query)
  if (!parsed.success) {
    throw new RetrieverError('E_UNSUPPORTED', 'a retrieval query is empty')
  }
  return parsed.data
}

function parseBatch(rawEntries: readonly unknown[]): CatalogEntry[] {
  if (!Array.isArray(rawEntries)) {
    throw new RetrieverError('E_UNSUPPORTED', 'the catalog batch is not a list')
  }
  const entries: CatalogEntry[] = []
  const seen = new Set<string>()
  for (const raw of rawEntries) {
    const parsed = CatalogEntrySchema.safeParse(raw)
    if (!parsed.success) {
      throw new RetrieverError('E_UNSUPPORTED', 'a catalog entry does not match the capability contract')
    }
    const id = parsed.data.capability.id
    if (seen.has(id)) {
      throw new RetrieverError('E_UNSUPPORTED', `duplicate capability id ${id}`)
    }
    seen.add(id)
    entries.push(parsed.data)
  }
  return entries
}

function partialMessage(stored: number): string {
  return `indexing stopped with prefix length ${stored}`
}

function resolveSearchLimit(limit: number | undefined): number {
  if (limit === undefined) return MAX_TOOLS_PER_TURN
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RetrieverError('E_UNSUPPORTED', 'search_tools limit is not a positive integer')
  }
  return Math.min(limit, MAX_TOOLS_PER_TURN)
}

export function createToolRetriever(options: {
  gateway: ModelGateway
  store: VectorStore
  log?: Logger
}): ToolRetriever {
  const { gateway, store } = options
  const log = options.log ?? createLogger()
  const catalog = new Map<string, CatalogRecord>()

  async function run<T>(op: string, body: () => Promise<T>): Promise<T> {
    try {
      return await body()
    } catch (error) {
      log.error('retriever.failed', { op, code: codeOf(error) })
      throw error
    }
  }

  function rank(hits: readonly VectorHit[], limit: number): RetrievedCapability[] {
    const known: Array<{ id: string; score: number; record: CatalogRecord }> = []
    for (const hit of hits) {
      const record = catalog.get(hit.id)
      if (!record) continue
      known.push({ id: hit.id, score: hit.score, record })
    }
    known.sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score
      if (left.id < right.id) return -1
      if (left.id > right.id) return 1
      return 0
    })
    return known.slice(0, limit).map((hit) => ({
      kind: 'capability' as const,
      id: hit.record.capability.id,
      description: hit.record.description,
      score: hit.score,
      capability: copyCapability(hit.record.capability),
    }))
  }

  async function embedAndRank(query: string, limit: number, signal?: AbortSignal): Promise<RetrievedCapability[]> {
    const text = parseQuery(query)
    const vector = await embedText(gateway, text, signal)
    let hits: VectorHit[]
    try {
      hits = await store.nearest(vector, limit)
    } catch {
      throw new RetrieverError('E_UNSUPPORTED', 'vector store query failed')
    }
    return rank(hits, limit)
  }

  return {
    async index(rawEntries, callOptions) {
      await run('index', async () => {
        const entries = parseBatch(rawEntries)
        let stored = 0
        try {
          for (let start = 0; start < entries.length; start += EMBED_BATCH_SIZE) {
            if (callOptions?.signal?.aborted) {
              throw new RetrieverError(
                stored === 0 ? 'E_TIMEOUT' : 'E_PARTIAL',
                stored === 0 ? 'aborted before the embedding call' : partialMessage(stored),
              )
            }
            const batch = entries.slice(start, start + EMBED_BATCH_SIZE)
            const vectors = await embedBatch(gateway, batch.map((entry) => entry.description), callOptions?.signal)
            for (const [offset, entry] of batch.entries()) {
              try {
                await store.upsert({ id: entry.capability.id, vector: vectors[offset] as number[] })
              } catch {
                throw new RetrieverError('E_UNSUPPORTED', 'vector store rejected the write')
              }
              catalog.set(entry.capability.id, {
                capability: copyCapability(entry.capability),
                description: entry.description,
              })
              stored += 1
              log.info('retriever.indexed', { id: entry.capability.id })
            }
          }
        } catch (error) {
          if (stored > 0 && !(error instanceof RetrieverError && error.code === 'E_PARTIAL')) {
            throw new RetrieverError('E_PARTIAL', partialMessage(stored))
          }
          throw error
        }
      })
    },

    async retrieve(query, callOptions) {
      return run('retrieve', async () => {
        const ranked = await embedAndRank(query, SEMANTIC_SLOTS, callOptions?.signal)
        const tools: SurfacedTool[] = [...coreTools(), ...ranked]
        if (tools.length > MAX_TOOLS_PER_TURN) {
          throw new RetrieverError('E_UNSUPPORTED', 'retrieval exceeded the per-turn tool cap')
        }
        log.info('retriever.retrieved', {
          count: tools.length,
          capabilityIds: ranked.map((item) => item.id),
        })
        return {
          tools,
          searchTools: { name: SEARCH_TOOLS.name, description: SEARCH_TOOLS.description },
        }
      })
    },

    async searchTools(query, callOptions) {
      return run('search_tools', async () => {
        const limit = resolveSearchLimit(callOptions?.limit)
        const ranked = await embedAndRank(query, limit, callOptions?.signal)
        if (ranked.length > MAX_TOOLS_PER_TURN) {
          throw new RetrieverError('E_UNSUPPORTED', 'search_tools exceeded the per-turn tool cap')
        }
        log.info('retriever.search_tools', {
          count: ranked.length,
          capabilityIds: ranked.map((item) => item.id),
        })
        return ranked
      })
    },
  }
}
