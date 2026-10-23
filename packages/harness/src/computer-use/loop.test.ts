import type { Capability, ToolResult } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import type { ModelGateway } from '../gateway/index.js'
import { raiseForT5, runComputerUse, viaToolInvoker, type CapabilityInvocation, type GateRequest } from './loop.js'

const capabilities: Capability[] = [
  { id: 'gui.vision.screenshot', tier: 0, rungs: ['T5'], dry_run: false, tier_escalation: [] },
  { id: 'gui.vision.click', tier: 2, rungs: ['T5'], dry_run: true, idempotency_key: 'k', tier_escalation: [] },
  { id: 'gui.vision.type', tier: 2, rungs: ['T5'], dry_run: true, idempotency_key: 'k', tier_escalation: [] },
  { id: 'gui.vision.key', tier: 2, rungs: ['T5'], dry_run: true, idempotency_key: 'k', tier_escalation: [] },
  { id: 'gui.vision.scroll', tier: 1, rungs: ['T5'], dry_run: true, idempotency_key: 'k', tier_escalation: [] },
]

function ok(after: unknown): ToolResult {
  return { ok: true, dry_run: false, before: null, after, undo_handle: null, undo_unavailable_reason: 'fake' }
}
function bad(after: unknown, explanation: string): ToolResult {
  return {
    ok: false, dry_run: false, before: null, after, undo_handle: null,
    undo_unavailable_reason: 'fake', error: { code: 'E_DENIED', explanation },
  }
}

function fakeGateway(actions: unknown[]) {
  const aliases: string[] = []
  const inputs: unknown[] = []
  let index = 0
  const gateway: ModelGateway = {
    resolve: (alias) => alias,
    spentTokens: () => 0,
    async embed(text, options) {
      return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
    },
    async embedMany(texts, options) {
      return Promise.all(texts.map((text) => this.embed(text, options)))
    },
    async complete(alias, input) {
      aliases.push(alias)
      inputs.push(input)
      const next = actions[index]
      index += 1
      return { alias: 'computer', model: 'fake', output: next, usage: { inputTokens: 1, outputTokens: 1 }, store: false }
    },
  }
  return { gateway, aliases, inputs }
}

function fakeWorld(override?: (call: CapabilityInvocation, log: string[]) => ToolResult | undefined) {
  const log: string[] = []
  const calls: CapabilityInvocation[] = []
  let clock = 0
  const invoker = {
    async invoke(call: CapabilityInvocation): Promise<ToolResult> {
      calls.push(call)
      log.push(call.capabilityId)
      const custom = override?.(call, log)
      if (custom) return custom
      if (call.capabilityId === 'gui.vision.screenshot') {
        return ok({ ref: `shot:${calls.length}`, path: '/fake/shot.png', width: 10, height: 10 })
      }
      return ok({ done: true })
    },
  }
  return {
    invoker,
    log,
    calls,
    now: () => clock,
    sleep: async (ms: number) => {
      clock += ms
    },
    tick: (ms: number) => {
      clock += ms
    },
  }
}

const allow = async () => true
const click = (x = 1) => ({ action: { type: 'click', x, y: 2 } })
const done = { action: { type: 'done', summary: 'finished' } }

describe('T-230 computer-use loop (harness)', () => {
  it('uses only the computer alias and speaks capability ids at rung T5', async () => {
    const model = fakeGateway([click(), done])
    const world = fakeWorld()
    const result = await runComputerUse({
      goal: 'press ok', taskId: 't1', gateway: model.gateway, invoker: world.invoker, capabilities, gate: allow,
    })
    expect(result).toMatchObject({ status: 'done', reason: 'done', actions: 1, summary: 'finished' })
    expect(new Set(model.aliases)).toEqual(new Set(['computer']))
    expect(world.calls.every((call) => call.rung === 'T5' && call.capabilityId.startsWith('gui.vision.'))).toBe(true)
    expect(world.calls[1]).toMatchObject({ capabilityId: 'gui.vision.click', args: { x: 1, y: 2 }, idempotencyKey: 't1:1' })
  })

  it('every T5 action verified by a follow-up observation', async () => {
    const model = fakeGateway([click(1), { action: { type: 'key', chord: 'cmd+s' } }, done])
    const world = fakeWorld()
    await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker: world.invoker, capabilities, gate: allow,
    })
    expect(world.log).toEqual([
      'gui.vision.screenshot',
      'gui.vision.click',
      'gui.vision.screenshot',
      'gui.vision.key',
      'gui.vision.screenshot',
    ])
    // The model sees the observation taken after its previous action, marked untrusted.
    expect(model.inputs[1]).toMatchObject({ observation: { ref: 'shot:3', untrusted: true } })
  })

  it('failure path: a missing observation stops the loop before the next action', async () => {
    let shots = 0
    const world = fakeWorld((call) => {
      if (call.capabilityId !== 'gui.vision.screenshot') return undefined
      shots += 1
      return shots === 1 ? undefined : bad(null, 'capture failed')
    })
    const model = fakeGateway([click(), click(2), done])
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker: world.invoker, capabilities, gate: allow,
    })
    expect(result.reason).toBe('observation_failed')
    expect(result.actions).toBe(1)
    expect(model.aliases).toHaveLength(1)
  })

  it('T5 rate limit enforced: the third action in a minute waits for the window', async () => {
    const model = fakeGateway([click(1), click(2), click(3), done])
    const world = fakeWorld()
    const waits: number[] = []
    const stamped: number[] = []
    const invoker = {
      invoke: async (call: CapabilityInvocation) => {
        if (call.capabilityId === 'gui.vision.click') stamped.push(world.now())
        return world.invoker.invoke(call)
      },
    }
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker, capabilities, gate: allow,
      maxActionsPerMinute: 2, now: world.now,
      sleep: async (ms) => {
        waits.push(ms)
        await world.sleep(ms)
      },
    })
    expect(result.status).toBe('done')
    expect(waits).toEqual([60_000])
    expect(stamped).toEqual([0, 0, 60_000])
    expect(stamped.filter((at) => at < 60_000)).toHaveLength(2)
  })

  it('risk is raised one level for T5 and the gate sees the raised tier', async () => {
    expect([0, 1, 2, 3].map((tier) => raiseForT5(tier as 0 | 1 | 2 | 3))).toEqual([1, 2, 3, 3])
    const seen: GateRequest[] = []
    const model = fakeGateway([
      { action: { type: 'scroll', dy: 10 } },
      click(),
      { action: { type: 'type', text: 'hunter2 secret' } },
      done,
    ])
    await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker: fakeWorld().invoker, capabilities,
      gate: async (request) => {
        seen.push(request)
        return true
      },
    })
    expect(seen.map((r) => [r.capabilityId, r.baseTier, r.tier, r.confirmation])).toEqual([
      ['gui.vision.scroll', 1, 2, 'notify'],
      ['gui.vision.click', 2, 3, 'confirm'],
      ['gui.vision.type', 2, 3, 'confirm'],
    ])
    expect(JSON.stringify(seen)).not.toContain('hunter2')
    expect(seen.every((r) => r.untrustedTarget)).toBe(true)
  })

  it('failure path: a refused gate stops before any input is sent', async () => {
    const world = fakeWorld()
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: fakeGateway([click(), done]).gateway, invoker: world.invoker, capabilities,
      gate: async () => false,
    })
    expect(result.reason).toBe('denied')
    expect(world.log).toEqual(['gui.vision.screenshot'])
  })

  it('stops on auto-yield without another model call or action', async () => {
    const world = fakeWorld((call) =>
      call.capabilityId === 'gui.vision.click' ? bad({ yielded: true, reason: 'physical_input' }, 'user took control') : undefined,
    )
    const model = fakeGateway([click(), click(2), done])
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker: world.invoker, capabilities, gate: allow,
    })
    expect(result.reason).toBe('yielded')
    expect(model.aliases).toHaveLength(1)
    expect(world.log).toEqual(['gui.vision.screenshot', 'gui.vision.click'])
  })

  it('stops on the kill switch signal, even mid action', async () => {
    const kill = new AbortController()
    const world = fakeWorld((call) => {
      if (call.capabilityId === 'gui.vision.click') kill.abort()
      return undefined
    })
    const model = fakeGateway([click(), click(2), done])
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: model.gateway, invoker: world.invoker, capabilities, gate: allow, signal: kill.signal,
    })
    expect(result.reason).toBe('killed')
    expect(model.aliases).toHaveLength(1)
    expect(world.log).toEqual(['gui.vision.screenshot', 'gui.vision.click'])
  })

  it('failure paths: invalid model output, action budget, needs_human', async () => {
    const run = (actions: unknown[], extra: Partial<Parameters<typeof runComputerUse>[0]> = {}) =>
      runComputerUse({
        goal: 'g', taskId: 't', gateway: fakeGateway(actions).gateway, invoker: fakeWorld().invoker, capabilities, gate: allow, ...extra,
      })
    expect((await run([{ action: { type: 'format_disk' } }])).reason).toBe('invalid_model_output')
    expect((await run([click(1), click(2), done], { maxActions: 1 })).reason).toBe('action_budget')
    expect(await run([{ action: { type: 'needs_human', reason: 'captcha' } }])).toMatchObject({
      reason: 'needs_human', detail: 'captcha',
    })
  })
})

describe('T-025 computer use carries a harness grant', () => {
  it('every call has a grant at the T5-raised tier, with the task, node and roots, built here and never by the model', async () => {
    const world = fakeWorld()
    const result = await runComputerUse({
      goal: 'press ok', taskId: 't1', nodeId: 'n7', roots: ['/work'], gateway: fakeGateway([click(), done]).gateway, invoker: world.invoker, capabilities, gate: allow,
    })
    expect(result.status).toBe('done')
    const shot = world.calls.find((call) => call.capabilityId === 'gui.vision.screenshot')
    expect(shot?.grant).toMatchObject({ tier: 1, method: 'auto', task_id: 't1', node_id: 'n7', roots: ['/work'] })
    const clicked = world.calls.find((call) => call.capabilityId === 'gui.vision.click')
    // A tier-2 click raised to 3 for T5: the gate's plain yes to a confirm-level request is a click.
    expect(clicked?.grant).toMatchObject({ tier: 3, method: 'click', triggers: [] })
  })

  it('a voice answer to a tier 3 action is a refusal, and nothing runs', async () => {
    const world = fakeWorld()
    const result = await runComputerUse({
      goal: 'g', taskId: 't', gateway: fakeGateway([click(), done]).gateway, invoker: world.invoker, capabilities, gate: async () => 'voice',
    })
    expect(result).toMatchObject({ status: 'stopped', reason: 'denied' })
    expect(world.calls.some((call) => call.capabilityId === 'gui.vision.click')).toBe(false)
  })

  it('viaToolInvoker hands the call and its grant to the harness invoker', async () => {
    const seen: unknown[] = []
    const invoker = viaToolInvoker({ async invoke(call) { seen.push(call); return { ok: true, dry_run: false, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'x' } } }, 'node-9')
    const grant = { tier: 1 as const, triggers: [], method: 'auto' as const, roots: [], org_domains: [], task_id: 't', node_id: 'node-9' }
    await invoker.invoke({ capabilityId: 'gui.vision.screenshot', rung: 'T5', args: {}, dryRun: false, idempotencyKey: 'k', grant, signal: new AbortController().signal })
    expect(seen[0]).toMatchObject({ nodeId: 'node-9', capabilityId: 'gui.vision.screenshot', rung: 'T5', grant })
  })
})

