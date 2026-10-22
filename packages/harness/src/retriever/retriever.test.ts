import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { CapabilitySchema, type Capability } from '@omnis/capability-spec'
import { createLogger } from '@omnis/shared'
import { describe, expect, it } from 'vitest'
import type { ModelCompletion, ModelGateway } from '../gateway/index.js'
import { CORE_TOOL_IDS, MAX_TOOLS_PER_TURN, SEARCH_TOOLS, SEMANTIC_SLOTS } from './core.js'
import { RetrieverError } from './errors.js'
import { DISTRACTOR_FIXTURES, RECALL_FIXTURES } from './fixtures/recall.js'
import { createToolRetriever, type SurfacedTool } from './index.js'
import { createMemoryVectorStore, type VectorStore } from './store.js'

function completion(output: unknown): ModelCompletion {
  return {
    alias: 'embed',
    model: 'alias-embed',
    output,
    usage: { inputTokens: 1, outputTokens: 0 },
    store: false,
  }
}

function gatewayOf(respond: (text: string) => unknown): {
  gateway: ModelGateway
  calls: string[]
  inputs: string[]
  signals: Array<AbortSignal | undefined>
} {
  const calls: string[] = []
  const inputs: string[] = []
  const signals: Array<AbortSignal | undefined> = []
  return {
    calls,
    inputs,
    signals,
    gateway: {
      resolve: () => 'alias-embed',
      spentTokens: () => 0,
      async complete() {
        throw new Error('the retriever must use gateway.embed, not complete')
      },
      async embed(text, options) {
        calls.push('embed')
        inputs.push(text)
        signals.push(options?.signal)
        return (respond(text) as { embedding: number[] }).embedding
      },
      async embedMany(texts, options) {
        return Promise.all(texts.map((text) => this.embed(text, options)))
      },
    },
  }
}

function readCap(id: string, tier: 0 | 1 | 2 | 3 = 0): Capability {
  return CapabilitySchema.parse({
    id,
    tier,
    rungs: ['T0'],
    dry_run: tier >= 1,
    idempotency_key: tier >= 1 ? `${id}:test` : undefined,
    tier_escalation: [],
  })
}

function capEntry(index: number): { capability: Capability; description: string } {
  const id = `test.fixture.tool_${String(index).padStart(2, '0')}`
  return { capability: readCap(id), description: `captool${String(index).padStart(2, '0')}` }
}

function capabilityIds(tools: readonly SurfacedTool[]): string[] {
  return tools.filter((tool) => tool.kind === 'capability').map((tool) => tool.id)
}

function tokensOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((token) => token.length >= 3)
}

function createLexicalEmbedder(corpus: readonly string[]): (text: string) => number[] {
  const index = new Map<string, number>()
  for (const text of corpus) {
    for (const token of tokensOf(text)) {
      if (!index.has(token)) index.set(token, index.size)
    }
  }
  const dimension = index.size
  return (text: string) => {
    const vector = new Array<number>(dimension).fill(0)
    for (const token of tokensOf(text)) {
      const at = index.get(token)
      if (at !== undefined) vector[at] += 1
    }
    let magnitude = 0
    for (const value of vector) magnitude += value * value
    magnitude = Math.sqrt(magnitude)
    if (magnitude === 0) return vector
    return vector.map((value) => value / magnitude)
  }
}

describe('T-009 tool retriever', () => {
  it('Retrieval returns ≤15 tools', async () => {
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store: createMemoryVectorStore(),
    })
    const crowded: Array<{ capability: Capability; description: string }> = []
    for (let index = 29; index >= 0; index -= 1) crowded.push(capEntry(index))
    await retriever.index(crowded)
    const saturated = await retriever.retrieve('anything')
    expect(saturated.tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN)
    expect(saturated.tools).toHaveLength(MAX_TOOLS_PER_TURN)
    expect(saturated.tools.slice(0, CORE_TOOL_IDS.length).map((tool) => tool.id)).toEqual([...CORE_TOOL_IDS])
    expect(capabilityIds(saturated.tools)).toEqual(
      Array.from({ length: SEMANTIC_SLOTS }, (_, index) => `test.fixture.tool_${String(index).padStart(2, '0')}`),
    )
    expect(saturated.tools.every((tool) => tool.id !== 'search_tools')).toBe(true)
    expect(saturated.searchTools).toEqual(SEARCH_TOOLS)
    expect(fake.calls.every((alias) => alias === 'embed')).toBe(true)

    const small = createToolRetriever({
      gateway: gatewayOf(() => ({ embedding: [1, 0] })).gateway,
      store: createMemoryVectorStore(),
    })
    await small.index([capEntry(1), capEntry(0)])
    const few = await small.retrieve('anything')
    expect(few.tools).toHaveLength(CORE_TOOL_IDS.length + 2)
    expect(few.tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN)
    expect(capabilityIds(few.tools)).toEqual(['test.fixture.tool_00', 'test.fixture.tool_01'])
  })

  it('core tools always present', async () => {
    const fake = gatewayOf(() => ({ embedding: [0, 1] }))
    const empty = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    const bare = await empty.retrieve('status')
    expect(bare.tools.map((tool) => tool.id)).toEqual([...CORE_TOOL_IDS])
    expect(bare.tools.every((tool) => tool.kind === 'core' && !('tier' in tool))).toBe(true)
    expect(bare.searchTools.name).toBe('search_tools')
    expect(fake.calls).toEqual(['embed'])

    const crowded = createToolRetriever({
      gateway: gatewayOf(() => ({ embedding: [1, 0] })).gateway,
      store: createMemoryVectorStore(),
    })
    const entries = []
    for (let index = 0; index < 30; index += 1) entries.push(capEntry(index))
    await crowded.index(entries)
    const full = await crowded.retrieve('status')
    expect(full.tools).toHaveLength(MAX_TOOLS_PER_TURN)
    expect(full.tools.slice(0, CORE_TOOL_IDS.length).map((tool) => tool.id)).toEqual([...CORE_TOOL_IDS])
    for (const id of CORE_TOOL_IDS) {
      expect(full.tools.filter((tool) => tool.id === id)).toHaveLength(1)
    }
  })

  it('recall test on fixture set passes', async () => {
    const indexed = [...RECALL_FIXTURES, ...DISTRACTOR_FIXTURES]
    expect(indexed.length).toBeGreaterThan(MAX_TOOLS_PER_TURN)
    const owner = new Map<string, string>()
    for (const fixture of indexed) {
      for (const token of tokensOf(fixture.description)) {
        expect(owner.get(token), token).toBeUndefined()
        owner.set(token, fixture.capability.id)
      }
    }
    for (const fixture of RECALL_FIXTURES) {
      for (const token of tokensOf(fixture.description)) {
        expect(tokensOf(fixture.query)).toContain(token)
      }
      for (const token of tokensOf(fixture.query)) {
        const ownerId = owner.get(token)
        if (ownerId !== undefined) expect(ownerId).toBe(fixture.capability.id)
      }
    }

    const embed = createLexicalEmbedder([
      ...indexed.map((fixture) => fixture.description),
      ...RECALL_FIXTURES.map((fixture) => fixture.query),
    ])
    const fake = gatewayOf((text) => ({ embedding: embed(text) }))
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store: createMemoryVectorStore(),
    })
    await retriever.index(indexed.map((fixture) => ({ capability: fixture.capability, description: fixture.description })))
    expect(fake.inputs.slice(0, indexed.length)).toEqual(indexed.map((fixture) => fixture.description))

    for (const fixture of RECALL_FIXTURES) {
      const result = await retriever.retrieve(fixture.query)
      expect(result.tools.length).toBeLessThanOrEqual(MAX_TOOLS_PER_TURN)
      expect(result.tools.slice(0, CORE_TOOL_IDS.length).map((tool) => tool.id)).toEqual([...CORE_TOOL_IDS])
      const capabilities = result.tools.filter((tool) => tool.kind === 'capability')
      expect(capabilities[0]).toMatchObject({
        kind: 'capability',
        id: fixture.capability.id,
        description: fixture.description,
        capability: fixture.capability,
      })
      expect(capabilities[0]?.capability.tier).toBe(fixture.capability.tier)
    }
    expect(fake.calls.every((alias) => alias === 'embed')).toBe(true)
  })

  it('each fixture capability fails closed when its embedding is unusable', async () => {
    let mode: 'bad' | 'good' = 'bad'
    const fake = gatewayOf(() => (mode === 'bad' ? { embedding: null } : { embedding: [1, 0, 0] }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    expect(RECALL_FIXTURES.length).toBeGreaterThan(0)
    for (const fixture of RECALL_FIXTURES) {
      await expect(
        retriever.index([{ capability: fixture.capability, description: fixture.description }]),
      ).rejects.toMatchObject({ name: 'RetrieverError', code: 'E_UNSUPPORTED' })
    }
    mode = 'good'
    expect(await retriever.searchTools('spotlightquery')).toEqual([])
    expect(fake.calls.length).toBe(RECALL_FIXTURES.length + 1)
  })

  it('index rejects an embedding that is not a numeric vector', async () => {
    for (const output of [{ embedding: 'nope' }, { embedding: [1, Number.POSITIVE_INFINITY] }, { text: 'hi' }]) {
      let mode: 'bad' | 'good' = 'bad'
      const fake = gatewayOf(() => (mode === 'bad' ? output : { embedding: [1, 0] }))
      const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
      await expect(
        retriever.index([{ capability: readCap('files.search.query'), description: 'spotlightquery' }]),
      ).rejects.toMatchObject({ code: 'E_UNSUPPORTED', message: 'embed output is not a numeric vector' })
      mode = 'good'
      expect(await retriever.searchTools('spotlightquery')).toEqual([])
      expect(fake.calls).toHaveLength(2)
    }
  })

  it('index stops with E_PARTIAL when a later embedding fails', async () => {
    const secret = 'hunter2'
    const shot = 'data:image/png;base64,AAAA'
    const embed = createLexicalEmbedder(['renamebatch', 'renamebatch requested'])
    const fake = gatewayOf((text) => {
      if (text.includes('BROKEN')) return { embedding: 'nope' }
      return { embedding: embed(text) }
    })
    const lines: string[] = []
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store: createMemoryVectorStore(),
      log: createLogger((line) => lines.push(line)),
    })
    let caught: unknown
    try {
      // Batches are all-or-nothing: a full first batch lands, the broken second one does not.
      await retriever.index([
        { capability: readCap('files.search.query'), description: 'renamebatch' },
        ...Array.from({ length: 99 }, (_, index) => capEntry(index)),
        {
          capability: readCap('test.fixture.list'),
          description: `BROKEN ${secret} ${shot} FILEBODY_SENTINEL`,
        },
      ])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RetrieverError)
    expect(caught).toMatchObject({
      code: 'E_PARTIAL',
      message: 'indexing stopped with prefix length 100',
    })
    const message = caught instanceof Error ? caught.message : ''
    expect(message).not.toContain(secret)
    expect(message).not.toContain(shot)
    expect(message).not.toContain('FILEBODY_SENTINEL')
    expect(message).not.toContain('BROKEN')
    expect(lines.join('\n')).not.toContain(secret)
    expect(lines.join('\n')).not.toContain('FILEBODY_SENTINEL')
    const found = await retriever.searchTools('renamebatch')
    expect(found[0]?.id).toBe('files.search.query')
  })

  it('index embeds descriptions in batches of 100 through gateway.embedMany', async () => {
    const sizes: number[] = []
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const gateway: ModelGateway = {
      ...fake.gateway,
      async embedMany(texts, options) {
        sizes.push(texts.length)
        return fake.gateway.embedMany(texts, options)
      },
    }
    const retriever = createToolRetriever({ gateway, store: createMemoryVectorStore() })
    await retriever.index(Array.from({ length: 250 }, (_, index) => capEntry(index)))
    expect(sizes).toEqual([100, 100, 50])
  })

  it('retrieve times out when the signal is already aborted', async () => {
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    await expect(retriever.retrieve('spotlightquery', { signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: 'E_TIMEOUT',
      message: 'aborted before the embedding call',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('search_tools returns E_UNSUPPORTED when the vector store fails', async () => {
    const secret = 'hunter2'
    const store: VectorStore = {
      async upsert(row) {
        throw new Error(`disk full ${row.id} ${secret} sk-supersecretvalue`)
      },
      async nearest() {
        throw new Error(`query failed ${secret} sk-supersecretvalue data:image/png;base64,AAAA`)
      },
    }
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const lines: string[] = []
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store,
      log: createLogger((line) => lines.push(line)),
    })
    await expect(
      retriever.index([{ capability: readCap('files.search.query'), description: `spotlightquery ${secret}` }]),
    ).rejects.toMatchObject({ code: 'E_UNSUPPORTED', message: 'vector store rejected the write' })
    await expect(retriever.searchTools(`find ${secret}`)).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'vector store query failed',
    })
    const blob = lines.join('\n')
    expect(blob).not.toContain(secret)
    expect(blob).not.toContain('sk-supersecretvalue')
    expect(blob).not.toContain('data:image/png;base64,AAAA')
    expect(blob).not.toContain('spotlightquery')
  })

  it('a dimension mismatch is E_UNSUPPORTED and does not include the query', async () => {
    const secret = 'hunter2'
    const vectors = [
      [1, 0],
      [1, 0, 0],
    ]
    let call = 0
    const fake = gatewayOf(() => ({ embedding: vectors[Math.min(call++, vectors.length - 1)] }))
    const lines: string[] = []
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store: createMemoryVectorStore(),
      log: createLogger((line) => lines.push(line)),
    })
    await retriever.index([{ capability: readCap('native.display.set_brightness'), description: 'brightnesslevel' }])
    await expect(retriever.retrieve(`set ${secret} brightnesslevel`)).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'vector store query failed',
    })
    const blob = lines.join('\n') + 'vector store query failed'
    expect(blob).not.toContain(secret)
    expect(blob).not.toContain('brightnesslevel')
  })

  it('secrets in a description or query never reach logs or errors', async () => {
    const secret = 'hunter2'
    const shot = 'data:image/png;base64,BBBB'
    const body = 'FILEBODY_SENTINEL'
    const lines: string[] = []
    const log = createLogger((line) => lines.push(line))
    const embed = createLexicalEmbedder(['spotlightquery', `please ${secret} spotlightquery`])
    const fake = gatewayOf((text) => ({ embedding: embed(text) }))
    const retriever = createToolRetriever({
      gateway: fake.gateway,
      store: createMemoryVectorStore(),
      log,
    })
    await retriever.index([
      { capability: readCap('files.search.query'), description: `spotlightquery ${secret} ${shot} ${body}` },
    ])
    const result = await retriever.retrieve(`please ${secret} spotlightquery ${shot}`)
    const blob = lines.join('\n')
    expect(blob).not.toContain(secret)
    expect(blob).not.toContain(shot)
    expect(blob).not.toContain(body)
    expect(JSON.stringify(result.tools.map((tool) => tool.id))).not.toContain(secret)
    expect(JSON.stringify({ search: result.searchTools, core: result.tools.filter((tool) => tool.kind === 'core') })).not.toContain(
      secret,
    )
    expect(result.tools.some((tool) => JSON.stringify(tool).includes(secret) && tool.kind === 'core')).toBe(false)
  })

  it('a query is not copied onto surfaced tools', async () => {
    const sentinel = 'INJECTED_TARGET'
    const embed = createLexicalEmbedder(['brightnesslevel', `please ${sentinel} brightnesslevel`])
    const fake = gatewayOf((text) => ({ embedding: embed(text) }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    await retriever.index([
      {
        capability: readCap('native.display.set_brightness', 1),
        description: 'brightnesslevel',
      },
    ])
    const result = await retriever.retrieve(`please ${sentinel} brightnesslevel`)
    expect(JSON.stringify(result)).not.toContain(sentinel)
    const surfaced = result.tools.find((tool) => tool.kind === 'capability')
    expect(surfaced?.kind).toBe('capability')
    if (surfaced?.kind === 'capability') {
      expect(surfaced.capability.tier).toBe(1)
      surfaced.capability.tier = 0
    }
    const again = await retriever.retrieve('brightnesslevel')
    const second = again.tools.find((tool) => tool.kind === 'capability')
    expect(second?.kind === 'capability' ? second.capability.tier : null).toBe(1)
  })

  it('returned capabilities keep their indexed tier', async () => {
    const prune = RECALL_FIXTURES.find((fixture) => fixture.capability.id === 'dev.docker.prune')
    const push = RECALL_FIXTURES.find((fixture) => fixture.capability.id === 'dev.git.push')
    expect(prune?.capability.tier).toBe(3)
    expect(push?.capability.tier_escalation).toEqual([{ trigger: 'git_force_push', raise_to: 3 }])
    const embed = createLexicalEmbedder([
      prune?.description ?? '',
      push?.description ?? '',
      prune?.query ?? '',
      push?.query ?? '',
    ])
    const fake = gatewayOf((text) => ({ embedding: embed(text) }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    await retriever.index([
      { capability: prune!.capability, description: prune!.description },
      { capability: push!.capability, description: push!.description },
    ])
    const result = await retriever.retrieve(prune!.query)
    const surfaced = result.tools.find((tool) => tool.kind === 'capability' && tool.id === 'dev.docker.prune')
    expect(surfaced?.kind === 'capability' ? surfaced.capability : null).toEqual(prune?.capability)
    if (surfaced?.kind === 'capability') surfaced.capability.tier = 0
    const reread = await retriever.retrieve(prune!.query)
    const again = reread.tools.find((tool) => tool.kind === 'capability' && tool.id === 'dev.docker.prune')
    expect(again?.kind === 'capability' ? again.capability.tier : null).toBe(3)
  })

  it('an empty query and a broken catalog entry do not call the model', async () => {
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    await expect(retriever.retrieve('   ')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'a retrieval query is empty',
    })
    await expect(retriever.searchTools('')).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    await expect(
      retriever.index([
        {
          capability: { id: 'files.search.query', tier: 1, rungs: ['T0'], dry_run: false, tier_escalation: [] },
          description: 'hunter2 spotlightquery',
        },
      ]),
    ).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'a catalog entry does not match the capability contract',
    })
    await expect(
      retriever.index([
        { capability: readCap('files.search.query'), description: 'one' },
        { capability: readCap('files.search.query'), description: 'two' },
      ]),
    ).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'duplicate capability id files.search.query',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('search_tools returns at most 15 tools', async () => {
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    const entries = []
    for (let index = 29; index >= 0; index -= 1) entries.push(capEntry(index))
    await retriever.index(entries)
    const capped = await retriever.searchTools('anything', { limit: 100 })
    expect(capped).toHaveLength(MAX_TOOLS_PER_TURN)
    expect(capped.map((item) => item.id)).toEqual(
      Array.from({ length: MAX_TOOLS_PER_TURN }, (_, index) => `test.fixture.tool_${String(index).padStart(2, '0')}`),
    )
    expect(capped.every((item) => item.kind === 'capability')).toBe(true)
    const two = await retriever.searchTools('anything', { limit: 2 })
    expect(two.map((item) => item.id)).toEqual(['test.fixture.tool_00', 'test.fixture.tool_01'])
    await expect(retriever.searchTools('anything', { limit: 0 })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
  })

  it('reindexing a capability replaces its description and vector', async () => {
    const embed = createLexicalEmbedder(['spotlightquery', 'directorylisting', 'directorylisting requested'])
    const fake = gatewayOf((text) => ({ embedding: embed(text) }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    const capability = readCap('files.search.query')
    await retriever.index([{ capability, description: 'spotlightquery' }])
    await retriever.index([{ capability, description: 'directorylisting' }])
    const found = await retriever.searchTools('directorylisting requested')
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ id: 'files.search.query', description: 'directorylisting' })
  })

  it('embed calls pass the abort signal and only the embed alias', async () => {
    const fake = gatewayOf(() => ({ embedding: [1, 0] }))
    const retriever = createToolRetriever({ gateway: fake.gateway, store: createMemoryVectorStore() })
    const controller = new AbortController()
    await retriever.retrieve('status', { signal: controller.signal })
    expect(fake.calls).toEqual(['embed'])
    expect(fake.signals[0]).toBe(controller.signal)
    expect(fake.inputs).toEqual(['status'])
  })

  it('memory index ranks the nearer vector first', async () => {
    const store = createMemoryVectorStore()
    await store.upsert({ id: 'files.search.query', vector: [1, 0] })
    await store.upsert({ id: 'native.power.sleep', vector: [0, 1] })
    const hits = await store.nearest([0.9, 0.1], 2)
    expect(hits.map((hit) => hit.id)).toEqual(['files.search.query', 'native.power.sleep'])
    const first = hits[0]?.score ?? 0
    const second = hits[1]?.score ?? 0
    expect(first).toBeGreaterThan(second)
  })

  it('retriever sources do not import a model SDK, tools, or sqlite-vec', () => {
    const banned =
      /from ['"]openai|from ['"]@openai|from ['"]sqlite-vec|require\(['"]openai|packages\/tools|gpt-|text-embedding|whisper-|tts-1/
    function listSources(dir: string): string[] {
      const out: string[] = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) out.push(...listSources(full))
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) out.push(full)
      }
      return out
    }
    const sources = listSources(import.meta.dirname)
    expect(sources.length).toBeGreaterThan(0)
    for (const file of sources) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(banned)
    }
  })
})
