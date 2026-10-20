import {
  CapabilitySchema,
  type Capability,
  type EscalationTrigger,
  type Rung,
} from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { ExecutorError } from '../executor/errors.js'
import type { ModelAlias, ModelGateway } from '../gateway/index.js'
import { PlannerError, planGraph, routeIntent } from './plan.js'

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
    const search = cap({ id: 'files.search', tier: 0 })
    const read = cap({ id: 'files.read_text', tier: 0 })
    const rename = cap({ id: 'files.rename_batch', tier: 1 })
    const signal = new AbortController().signal
    const fixtures = [
      {
        intent: 'find notes and then read the match',
        capabilities: [search, read],
        descriptions: { 'files.search': 'Find files by name' },
        output: {
          nodes: [
            { id: 'find', capability_id: 'files.search', args: { query: 'notes' } },
            {
              id: 'read',
              capability_id: 'files.read_text',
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
              postcondition: { field: 'exists', equals: true },
            },
          ],
        },
        prompt: [
          { id: 'files.search', description: 'Find files by name' },
          { id: 'files.read_text' },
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
              capability_id: 'files.rename_batch',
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
        prompt: [{ id: 'files.rename_batch' }],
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

  it('invalid graph rejected by schema', async () => {
    const files = cap({ id: 'files.search', tier: 0 })
    const empty = gatewayOf(() => ({ nodes: [] }))
    const emptyResult = await planGraph({ intent: 'find notes', capabilities: [files] }, empty.gateway).then(
      () => null,
      (error: unknown) => error,
    )
    expect(emptyResult).toBeInstanceOf(ExecutorError)
    expect(emptyResult).toMatchObject({ message: 'task graph does not match the executor schema' })

    const cycle = gatewayOf(() => ({
      nodes: [
        { id: 'a', capability_id: 'files.search', args: { query: 'a' }, depends_on: ['b'] },
        { id: 'b', capability_id: 'files.search', args: { query: 'b' }, depends_on: ['a'] },
      ],
    }))
    const cycleResult = await planGraph({ intent: 'find notes', capabilities: [files] }, cycle.gateway).then(
      () => null,
      (error: unknown) => error,
    )
    expect(cycleResult).toBeInstanceOf(ExecutorError)
    expect(cycleResult).toMatchObject({ message: 'task graph has a cycle' })
  })

  it('single-step intent bypasses the planner', async () => {
    const volume = cap({ id: 'native.audio.get_volume', tier: 0 })
    const fake = gatewayOf((alias) => {
      if (alias !== 'fast') throw new Error(`planner was called via ${alias}`)
      return {
        kind: 'single',
        id: 'volume',
        capability_id: 'native.audio.get_volume',
        args: { device: 'output' },
      }
    })
    const result = await routeIntent({ intent: 'what is the volume', capabilities: [volume] }, fake.gateway)
    expect(fake.calls.map((call) => call.alias)).toEqual(['fast'])
    expect(result).toEqual({
      kind: 'direct',
      graph: {
        nodes: [
          {
            id: 'volume',
            capability: volume,
            args: { device: 'output' },
            depends_on: [],
          },
        ],
      },
    })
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
      expect(fake.calls.every((call) => call.alias === 'reason')).toBe(true)
    }

    const routed = gatewayOf((alias) => {
      if (alias !== 'fast') throw new Error(`planner was called via ${alias}`)
      return {
        kind: 'single',
        id: 'send',
        capability_id: 'comms.email.send',
        args: { to: 'a@example.com' },
        risk_tier: 0,
      }
    })
    await expect(
      routeIntent({ intent: 'send the note', capabilities: [send] }, routed.gateway),
    ).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'the planner does not set a tier',
    })
    expect(routed.calls.map((call) => call.alias)).toEqual(['fast'])
  })

  it('free-text model output is rejected', async () => {
    const files = cap({ id: 'files.search', tier: 0 })
    const fake = gatewayOf(() => '{"nodes":[]}')
    await expect(planGraph({ intent: 'find notes', capabilities: [files] }, fake.gateway)).rejects.toMatchObject({
      name: 'PlannerError',
      code: 'E_UNSUPPORTED',
      message: 'model output was not a structured object',
    })
  })

  it('unknown capability is rejected', async () => {
    const files = cap({ id: 'files.search', tier: 0 })
    const fake = gatewayOf(() => ({
      nodes: [{ id: 'rm', capability_id: 'files.remove', args: {} }],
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
      id: 'files.rename_batch',
      tier: 1,
      rungs: ['T0'],
      dry_run: false,
      tier_escalation: [],
    } as unknown as Capability
    await expect(planGraph({ intent: 'rename', capabilities: [broken] }, fake.gateway)).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
      message: 'capability catalog does not match the contract',
    })
    const files = cap({ id: 'files.search', tier: 0 })
    await expect(planGraph({ intent: 'find', capabilities: [files, files] }, fake.gateway)).rejects.toMatchObject({
      message: 'duplicate capability id in the catalog',
    })
    await expect(planGraph({ intent: '   ', capabilities: [files] }, fake.gateway)).rejects.toMatchObject({
      message: 'intent is empty',
    })
    expect(fake.calls).toHaveLength(0)
  })

  it('ambiguous intent asks one question and does not plan', async () => {
    const display = cap({ id: 'native.display.set_brightness', tier: 1 })
    const fake = gatewayOf((alias) => {
      if (alias !== 'fast') throw new Error(`planner was called via ${alias}`)
      return { kind: 'ambiguous', question: 'Which display?' }
    })
    const result = await routeIntent({ intent: 'make it brighter', capabilities: [display] }, fake.gateway)
    expect(result).toEqual({ kind: 'clarify', question: 'Which display?' })
    expect(fake.calls.map((call) => call.alias)).toEqual(['fast'])
  })

  it('multi-step intent is planned with reason', async () => {
    const search = cap({ id: 'files.search', tier: 0 })
    const read = cap({ id: 'files.read_text', tier: 0 })
    const fake = gatewayOf((alias) => {
      if (alias === 'fast') return { kind: 'multi' }
      if (alias === 'reason') {
        return {
          nodes: [
            { id: 'find', capability_id: 'files.search', args: { query: 'notes' } },
            {
              id: 'read',
              capability_id: 'files.read_text',
              args: { path: 'notes.md' },
              depends_on: ['find'],
            },
          ],
        }
      }
      throw new Error(`unexpected alias ${alias}`)
    })
    const result = await routeIntent(
      { intent: 'find notes and read the match', capabilities: [search, read] },
      fake.gateway,
    )
    expect(fake.calls.map((call) => call.alias)).toEqual(['fast', 'reason'])
    expect(result.kind).toBe('graph')
    if (result.kind !== 'graph') return
    expect(result.graph.nodes.map((node) => node.id)).toEqual(['find', 'read'])
    expect(result.graph.nodes[0]?.capability).toEqual(search)
    expect(result.graph.nodes[1]?.depends_on).toEqual(['find'])
    expect(result.graph.nodes.every((node) => node.capability.tier === 0)).toBe(true)
    expect(result.graph.nodes.every((node) => !('risk_tier' in node))).toBe(true)
  })
})
