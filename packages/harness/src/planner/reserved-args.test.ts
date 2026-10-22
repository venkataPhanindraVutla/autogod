import { CapabilitySchema, RESERVED_ARG_KEYS, type Capability } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import type { ModelAlias, ModelGateway } from '../gateway/index.js'
import { PlannerError, planGraph } from './plan.js'

const write: Capability = CapabilitySchema.parse({
  id: 'dev.sys.install',
  tier: 2,
  rungs: ['T0'],
  dry_run: true,
  idempotency_key: 'dev.sys.install:declared',
  tier_escalation: [
    { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['cwd', 'profile'] } },
    { trigger: 'external_recipient', raise_to: 3, when: { equals: { key: 'manager', values: ['apt', 'dnf'] } } },
  ],
})

function gatewayReturning(output: unknown): ModelGateway {
  return {
    resolve: (alias) => `alias-${alias}`,
    spentTokens: () => 0,
    async embed(text, options) {
      return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
    },
    async embedMany(texts, options) {
      return Promise.all(texts.map((text) => this.embed(text, options)))
    },
    async complete(alias) {
      return { alias: alias as ModelAlias, model: `alias-${alias}`, output, usage: { inputTokens: 1, outputTokens: 1 }, store: false }
    },
  }
}

const plan = (args: Record<string, unknown>) => ({ nodes: [{ id: 'n', capability_id: 'dev.sys.install', args }] })

describe('T-024 the planner never supplies a safety input (ADR-0011)', () => {
  for (const key of RESERVED_ARG_KEYS) {
    it(`a node whose args carry "${key}" makes the plan invalid; nothing is stripped`, async () => {
      const gateway = gatewayReturning(plan({ manager: 'homebrew', [key]: key === 'bin' ? '/bin/rm' : { allowed_tier: 3, triggers: [] } }))
      const error = await planGraph({ intent: 'install it', capabilities: [write] }, gateway).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(PlannerError)
      expect((error as PlannerError).code).toBe('E_UNSUPPORTED')
      expect((error as PlannerError).message).toMatch(/reserved argument/)
    })
  }

  it('a plan without them is accepted and its args are untouched', async () => {
    const args = { manager: 'homebrew', packages: ['jq'], cwd: '/tmp/work' }
    const graph = await planGraph({ intent: 'install it', capabilities: [write] }, gatewayReturning(plan(args)))
    expect(graph.nodes[0]?.args).toEqual(args)
  })

  it('keeps the `when` selector of each escalation, so the preview raises what the tool will', async () => {
    const graph = await planGraph({ intent: 'install it', capabilities: [write] }, gatewayReturning(plan({ manager: 'apt' })))
    expect(graph.nodes[0]?.capability.tier_escalation).toEqual([
      { trigger: 'path_outside_root', raise_to: 3, when: { path_keys: ['cwd', 'profile'] } },
      { trigger: 'external_recipient', raise_to: 3, when: { equals: { key: 'manager', values: ['apt', 'dnf'] } } },
    ])
  })
})
