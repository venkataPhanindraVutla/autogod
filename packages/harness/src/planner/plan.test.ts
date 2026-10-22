import {
  CapabilitySchema,
  type Capability,
  type EscalationTrigger,
  type Rung,
} from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { ExecutorError } from '../executor/errors.js'
import type { ModelAlias, ModelGateway } from '../gateway/index.js'
import { PlannerError, planGraph } from './plan.js'

function cap(fields: {
  id: string
  tier: 0 | 1 | 2 | 3
  rungs?: readonly Rung[]
  trigger?: EscalationTrigger
  raiseTo?: 1 | 2 | 3
}): Capability {
  return CapabilitySchema.parse({
    id: fields.id,
    tier: fields.tier,
    rungs: [...(fields.rungs ?? ['T0'])],
    dry_run: fields.tier >= 1,
    idempotency_key: fields.tier >= 1 ? `${fields.id}:once` : undefined,
    tier_escalation:
      fields.trigger && fields.raiseTo ? [{ trigger: fields.trigger, raise_to: fields.raiseTo }] : [],
  })
}

function gatewayOf(respond: (alias: string, input: unknown) => unknown): {
  gateway: ModelGateway
  calls: Array<{ alias: string; input: unknown; signal: AbortSignal | undefined }>
} {
  const calls: Array<{ alias: string; input: unknown; signal: AbortSignal | undefined }> = []
  return {
    calls,
    gateway: {
      resolve: (alias) => `alias-${alias}`,
      spentTokens: () => 0,
      async embed(text, options) {
        return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
      },
      async embedMany(texts, options) {
        return Promise.all(texts.map((text) => this.embed(text, options)))
      },
      async complete(alias, input, options) {
        calls.push({ alias, input, signal: options?.signal })
        return {
          alias: alias as ModelAlias,
          model: `alias-${alias}`,
          output: respond(alias, input),
          usage: { inputTokens: 1, outputTokens: 1 },
          store: false,
        }
      },
    },
  }
}

function promptCapabilities(input: unknown): Array<Record<string, unknown>> {
  if (typeof input !== 'object' || input === null || !('capabilities' in input)) {
    throw new Error('model input has no capabilities')
  }
  const value = input.capabilities
  if (!Array.isArray(value)) throw new Error('capabilities were not a list')
  return value as Array<Record<string, unknown>>
}

function nodeSchemaProperties(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || !('json_schema' in input)) {
    throw new Error('model input has no json schema')
  }
  const schema = input.json_schema
  if (typeof schema !== 'object' || schema === null || !('properties' in schema)) {
    throw new Error('json schema has no properties')
  }
  const properties = schema.properties
  if (typeof properties !== 'object' || properties === null || !('nodes' in properties)) {
    throw new Error('json schema has no nodes')
  }
  const nodes = properties.nodes
  if (typeof nodes !== 'object' || nodes === null || !('items' in nodes)) {
    throw new Error('json schema nodes have no items')
  }
  const items = nodes.items
  if (typeof items !== 'object' || items === null || !('properties' in items)) {
    throw new Error('json schema node has no properties')
  }
  const nodeProperties = items.properties
  if (typeof nodeProperties !== 'object' || nodeProperties === null) {
    throw new Error('json schema node properties are empty')
  }
  return nodeProperties as Record<string, unknown>
}

describe('T-008 intent router and planner', () => {
  it('Golden intent → graph fixtures pass', async () => {
    const search = cap({ id: 'files.search.query', tier: 0 })
    const read = cap({ id: 'test.fixture.read_text', tier: 0 })
    const rename = cap({ id: 'files.crud.rename_batch', tier: 1 })
    const signal = new AbortController().signal
    const fixtures = [
      {
        intent: 'find notes and then read the match',
        capabilities: [search, read],
        descriptions: { 'files.search.query': 'Find files by name' },
        output: {
          nodes: [
            { id: 'find', capability_id: 'files.search.query', args: { query: 'notes' } },
            {
              id: 'read',
              capability_id: 'test.fixture.read_text',
              args: { path: 'notes.md' },
              depends_on: ['find'],
              postcondition: { field: 'exists', equals: true },
            },
          ],
        },
        expected: {
          nodes: [
            {
              id: 'find',
              capability: search,
              args: { query: 'notes' },
              depends_on: [],
            },
            {
              id: 'read',
              capability: read,
              args: { path: 'notes.md' },
              depends_on: ['find'],
            },
          ],
        },
        prompt: [
          { id: 'files.search.query', description: 'Find files by name' },
          { id: 'test.fixture.read_text' },
        ],
      },
      {
        intent: 'rename the notes file',
        capabilities: [rename],
        descriptions: undefined,
        output: {
          nodes: [
            {
              id: 'rename',
              capability_id: 'files.crud.rename_batch',
              args: { path: '/tmp/work/a.txt', name: 'b.txt' },
              rung_preference: 'T0',
              postcondition: { field: 'path', equals: '/tmp/work/b.txt' },
              rollback: 'trash',
            },
          ],
        },
        expected: {
          nodes: [
            {
              id: 'rename',
              capability: rename,
              args: { path: '/tmp/work/a.txt', name: 'b.txt' },
              depends_on: [],
              rung_preference: 'T0',
              postcondition: { field: 'path', equals: '/tmp/work/b.txt' },
              rollback: 'trash',
            },
          ],
        },
        prompt: [{ id: 'files.crud.rename_batch' }],
      },
    ]

    for (const fixture of fixtures) {
      const fake = gatewayOf((alias) => {
        if (alias !== 'reason') throw new Error(`unexpected alias ${alias}`)
        return fixture.output
      })
      const graph = await planGraph(
        {
          intent: fixture.intent,
          capabilities: fixture.capabilities,
          descriptions: fixture.descriptions,
          signal,
        },
        fake.gateway,
      )
      expect(graph).toEqual(fixture.expected)
      expect(fake.calls.map((call) => call.alias)).toEqual(['reason'])
      expect(fake.calls[0]?.signal).toBe(signal)
      expect(promptCapabilities(fake.calls[0]?.input)).toEqual(fixture.prompt)
      expect(promptCapabilities(fake.calls[0]?.input).every((item) => !('tier' in item))).toBe(true)
      const properties = nodeSchemaProperties(fake.calls[0]?.input)
      expect(properties).not.toHaveProperty('risk_tier')
      expect(properties).not.toHaveProperty('tier')
      expect(properties).not.toHaveProperty('capability')
      expect(graph.nodes.every((node) => !('risk_tier' in node))).toBe(true)
    }
  })

  it('strips conditions from tier-0 nodes and keeps them on tier 1 and above', async () => {
    const read = cap({ id: 'native.power.battery', tier: 0 })
    const rename = cap({ id: 'files.crud.rename_batch', tier: 1 })
    const check = { field: 'battery_status_available', equals: true }
    const fake = gatewayOf(() => ({
      nodes: [
        { id: 'battery', capability_id: 'native.power.battery', precondition: check, postcondition: check },
        {
          id: 'rename',
          capability_id: 'files.crud.rename_batch',
          args: { path: '/tmp/work/a.txt', name: 'b.txt' },
          depends_on: ['battery'],
          precondition: { field: 'exists', equals: true },
          postcondition: { field: 'path', equals: '/tmp/work/b.txt' },
        },
      ],
    }))
    const graph = await planGraph({ intent: 'battery then rename', capabilities: [read, rename] }, fake.gateway)
    const [battery, renamed] = graph.nodes
    expect(battery).not.toHaveProperty('precondition')
    expect(battery).not.toHaveProperty('postcondition')
    expect(renamed?.precondition).toEqual({ field: 'exists', equals: true })
    expect(renamed?.postcondition).toEqual({ field: 'path', equals: '/tmp/work/b.txt' })
    expect(JSON.stringify(fake.calls[0]?.input)).toContain('Postconditions are only for state-changing steps')
  })

  it('an empty rollback string is read as no rollback (seen live)', async () => {
    const read = cap({ id: 'native.power.battery', tier: 0 })
    const fake = gatewayOf(() => ({
      nodes: [{ id: 'read_battery', capability_id: 'native.power.battery', args: {}, depends_on: [], rung_preference: 'T0', rollback: '' }],
    }))
    const graph = await planGraph({ intent: 'what is my battery level', capabilities: [read] }, fake.gateway)
    expect(graph.nodes[0]?.capability.id).toBe('native.power.battery')
    expect(graph.nodes[0]).not.toHaveProperty('rollback')
  })

  it('invalid graph rejected by schema', async () => {
    const files = cap({ id: 'files.search.query', tier: 0 })
    const empty = gatewayOf(() => ({ nodes: [] }))
    const emptyResult = await planGraph({ intent: 'find notes', capabilities: [files] }, empty.gateway).then(
      () => null,
      (error: unknown) => error,
    )
    // T-031: no steps is its own signal, not a schema failure.
    expect(emptyResult).toMatchObject({ code: 'E_NO_STEPS' })

    const cycle = gatewayOf(() => ({
      nodes: [
        { id: 'a', capability_id: 'files.search.query', args: { query: 'a' }, depends_on: ['b'] },
        { id: 'b', capability_id: 'files.search.query', args: { query: 'b' }, depends_on: ['a'] },
      ],
    }))
    const cycleResult = await planGraph({ intent: 'find notes', capabilities: [files] }, cycle.gateway).then(
      () => null,
      (error: unknown) => error,
    )
    expect(cycleResult).toBeInstanceOf(ExecutorError)
    expect(cycleResult).toMatchObject({ message: 'task graph has a cycle' })
  })

  it('planGraph never calls fast', async () => {
    const volume = cap({ id: 'native.audio.get_volume', tier: 0 })
    const fake = gatewayOf((alias) => {
      if (alias !== 'reason') throw new Error(`unexpected alias ${alias}`)
      return {
        nodes: [
          {
            id: 'volume',
            capability_id: 'native.audio.get_volume',
            args: { device: 'output' },
          },
        ],
      }
    })
    const graph = await planGraph({ intent: 'what is the volume', capabilities: [volume] }, fake.gateway)
    expect(fake.calls.map((call) => call.alias)).toEqual(['reason'])
    expect(graph.nodes).toHaveLength(1)
    expect(graph.nodes[0]?.capability.tier).toBe(0)
  })

  it('a model-supplied tier is not applied', async () => {
    const send = cap({
      id: 'comms.email.send',
      tier: 2,
      trigger: 'external_recipient',
      raiseTo: 3,
    })
    const extras = [
      { risk_tier: 0 },
      { tier: 0 },
      { capability: { id: 'comms.email.send', tier: 0 } },
    ]
    for (const extra of extras) {
      const fake = gatewayOf(() => ({
        nodes: [{ id: 'send', capability_id: 'comms.email.send', args: { to: 'a@example.com' }, ...extra }],
      }))
      await expect(
        planGraph({ intent: 'send the note', capabilities: [send] }, fake.gateway),
      ).rejects.toBeInstanceOf(PlannerError)
      await expect(
        planGraph({ intent: 'send the note', capabilities: [send] }, fake.gateway),
      ).rejects.toMatchObject({
        code: 'E_UNSUPPORTED',
        message: 'the planner does not set a tier',
      })
      expect(fake.calls.map((call) => call.alias)).toEqual(['reason', 'reason'])
    }
  })

  it('T-031 an empty graph is E_NO_STEPS, not a schema failure', async () => {
    const files = cap({ id: 'files.search.query', tier: 0 })
    const fake = gatewayOf(() => ({ nodes: [] }))
    const error = await planGraph({ intent: 'what can you do', capabilities: [files] }, fake.gateway).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(PlannerError)
    expect(error).toMatchObject({ code: 'E_NO_STEPS' })
    expect(error).not.toBeInstanceOf(ExecutorError)
  })

  it('free-text model output is rejected', async () => {
    const files = cap({ id: 'files.search.query', tier: 0 })
    const fake = gatewayOf(() => '{"nodes":[]}')
    await expect(planGraph({ intent: 'find notes', capabilities: [files] }, fake.gateway)).rejects.toMatchObject({
      name: 'PlannerError',
      code: 'E_UNSUPPORTED',
      message: 'model output was not a structured object',
    })
  })

  it('unknown capability is rejected', async () => {
    const files = cap({ id: 'files.search.query', tier: 0 })
    const fake = gatewayOf(() => ({
      nodes: [{ id: 'rm', capability_id: 'test.fixture.remove', args: {} }],
    }))
    await expect(planGraph({ intent: 'remove it', capabilities: [files] }, fake.gateway)).rejects.toMatchObject({
      name: 'PlannerError',
      code: 'E_UNSUPPORTED',
      message: 'capability is not in the surfaced catalog',
    })
  })

  it('invalid planner input is rejected before the model call', async () => {
    const fake = gatewayOf(() => ({ nodes: [] }))
    const broken = {
      id: 'files.crud.rename_batch',
      tier: 1,
      rungs: ['T0'],
      dry_run: false,
      tier_escalation: [],
    } as unknown as Capability
    await expect(planGraph({ intent: 'rename', capabilities: [broken] }, fake.gateway)).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability catalog does not match the contract',
    })
    const files = cap({ id: 'files.search.query', tier: 0 })
    await expect(planGraph({ intent: 'find', capabilities: [files, files] }, fake.gateway)).rejects.toMatchObject({
      message: 'duplicate capability id in the catalog',
    })
    await expect(planGraph({ intent: '   ', capabilities: [files] }, fake.gateway)).rejects.toMatchObject({
      message: 'intent is empty',
    })
    expect(fake.calls).toHaveLength(0)
  })
})
