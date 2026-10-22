/**
 * T-024 (ADR-0011) at the executor: the grant a tool is called with, reserved argument keys, per-call
 * idempotency keys, the legacy bridge, the run-time raise and the tier probe.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CapabilitySchema,
  RESERVED_ARG_KEYS,
  ToolResultSchema,
  type Capability,
  type EscalationTrigger,
  type ToolResult,
} from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { buildGrant, idempotencyKeyFor, legacyArgsFromGrant, openCheckpointStore, probeGraph, runGraph, type ToolCall, type ToolInvoker } from './index.js'
import { parseGraph } from './graph.js'

const roots = ['/tmp/work']

function capability(id: string, tier: 0 | 1 | 2 | 3, escalation: Capability['tier_escalation'] = []): Capability {
  return CapabilitySchema.parse({
    id,
    tier,
    rungs: ['T0'],
    dry_run: tier >= 1,
    idempotency_key: tier >= 1 ? `${id}:declared` : undefined,
    tier_escalation: escalation,
  })
}

function applied(call: ToolCall): ToolResult {
  return ToolResultSchema.parse({ ok: true, dry_run: call.dryRun, before: null, after: { done: true }, undo_handle: call.dryRun ? null : 'undo-1', ...(call.dryRun ? { undo_unavailable_reason: 'dry run' } : {}) })
}

function refused(code: 'E_DENIED' | 'E_TIMEOUT', extra: { required_tier?: 0 | 1 | 2 | 3; required_triggers?: EscalationTrigger[] } = {}): ToolResult {
  return ToolResultSchema.parse({
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'not applied',
    error: { code, explanation: 'refused', ...extra },
  })
}

function scratch<T>(use: (store: ReturnType<typeof openCheckpointStore>, dbPath: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-grant-'))
  const dbPath = path.join(dir, 'tasks.sqlite')
  const store = openCheckpointStore(dbPath)
  return use(store, dbPath).finally(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
}

function recorder(answer: (call: ToolCall) => ToolResult = applied, argKeys?: ReadonlySet<string>): ToolInvoker & { calls: ToolCall[]; live: () => ToolCall[] } {
  const calls: ToolCall[] = []
  return {
    calls,
    live: () => calls.filter((call) => !call.dryRun),
    async invoke(call) {
      calls.push(call)
      return answer(call)
    },
    ...(argKeys ? { argKeys: () => argKeys } : {}),
  }
}

function graphOf(...nodes: Array<{ id: string; capability: Capability; args?: Record<string, unknown>; depends_on?: string[] }>) {
  return { nodes: nodes.map((node) => ({ args: {}, depends_on: [], ...node })) }
}

describe('T-024 reserved argument keys', () => {
  for (const key of RESERVED_ARG_KEYS) {
    it(`a node whose args carry "${key}" fails with E_DENIED before anything runs, and nothing is asked or invoked`, async () => {
      await scratch(async (store) => {
        const invoke = recorder()
        const result = await runGraph({
          taskId: 't',
          graph: graphOf({ id: 'n', capability: capability('test.fixture.write', 1), args: { path: '/tmp/work/a', [key]: key === 'bin' ? '/bin/rm' : { allowed_tier: 3, triggers: [] } } }),
          store,
          invoke,
          policy: { roots },
        })
        expect(result.status).toBe('failed')
        expect(result.outcomes[0]).toMatchObject({ nodeId: 'n', status: 'failed', errorCode: 'E_DENIED' })
        expect(invoke.calls).toEqual([])
      })
    })
  }

  it('a node that is already committed is not failed by a later check of the same graph', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      const graph = graphOf({ id: 'n', capability: capability('test.fixture.read', 0), args: { path: '/tmp/work/a' } })
      expect((await runGraph({ taskId: 't', graph, store, invoke, policy: { roots } })).status).toBe('succeeded')
      expect((await runGraph({ taskId: 't', graph, store, invoke, policy: { roots } })).status).toBe('succeeded')
      expect(invoke.calls).toHaveLength(1)
    })
  })
})

describe('T-024 the grant is the node decision', () => {
  it('tier 0 is auto, carries the daemon roots and org domains, and names the task and node', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      await runGraph({ taskId: 'task-9', graph: graphOf({ id: 'read', capability: capability('test.fixture.read', 0), args: { path: '/tmp/work/a' } }), store, invoke, policy: { roots, orgDomains: ['example.com'] } })
      expect(invoke.calls).toHaveLength(1)
      expect(invoke.calls[0]?.grant).toEqual({ tier: 0, triggers: [], method: 'auto', roots, org_domains: ['example.com'], task_id: 'task-9', node_id: 'read' })
    })
  })

  it('tier 1 is auto; tier 2 under notify is notify', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      await runGraph({
        taskId: 't',
        graph: graphOf(
          { id: 'one', capability: capability('test.fixture.one', 1) },
          { id: 'two', capability: capability('test.fixture.two', 2) },
        ),
        store,
        invoke,
        policy: { roots, tier2Mode: 'notify' },
      })
      const grants = new Map(invoke.live().map((call) => [call.nodeId, call.grant]))
      expect(grants.get('one')).toMatchObject({ tier: 1, method: 'auto' })
      expect(grants.get('two')).toMatchObject({ tier: 2, method: 'notify' })
    })
  })

  it('tier 2 under ask carries the method that approved it, voice included', async () => {
    await scratch(async (store) => {
      for (const method of ['voice', 'click', 'key'] as const) {
        const invoke = recorder()
        await runGraph({
          taskId: `t-${method}`,
          graph: graphOf({ id: 'n', capability: capability('test.fixture.two', 2) }),
          store,
          invoke,
          policy: { roots, tier2Mode: 'ask' },
          approvals: [{ nodeId: 'n', method }],
        })
        expect(invoke.live()[0]?.grant).toMatchObject({ tier: 2, method })
      }
    })
  })

  it('a tier-3 node carries the triggers that raised it and the click or key that approved it, and voice never produces a tier-3 grant', async () => {
    await scratch(async (store) => {
      const delete3 = capability('test.fixture.delete', 1, [{ trigger: 'path_outside_root', raise_to: 3 }])
      for (const method of ['click', 'key'] as const) {
        const invoke = recorder()
        await runGraph({
          taskId: `t-${method}`,
          graph: graphOf({ id: 'n', capability: delete3, args: { path: '/etc/hosts' } }),
          store,
          invoke,
          policy: { roots },
          approvals: [{ nodeId: 'n', method }],
        })
        expect(invoke.live()[0]?.grant).toMatchObject({ tier: 3, method, triggers: ['path_outside_root'] })
      }
      const voiced = recorder()
      await expect(
        runGraph({ taskId: 't-voice', graph: graphOf({ id: 'n', capability: delete3, args: { path: '/etc/hosts' } }), store, invoke: voiced, policy: { roots }, approvals: [{ nodeId: 'n', method: 'voice' }] }),
      ).rejects.toThrow(/tier 3 approval requires a click or a key press/)
      expect(voiced.calls).toEqual([])
      expect(() => buildGrant({ tier: 3, triggers: [], method: 'voice', roots, orgDomains: [], taskId: 't', nodeId: 'n' })).toThrow()
      expect(() => buildGrant({ tier: 3, triggers: [], method: 'auto', roots, orgDomains: [], taskId: 't', nodeId: 'n' })).toThrow()
    })
  })
})

describe('T-024 the legacy bridge (legacyArgsFromGrant)', () => {
  const accepted = new Set(['path', 'policy', 'roots', 'org_domains', 'confirmed', 'resend_confirmed', 'bin'])

  it('writes policy, roots and org_domains from the grant, and confirmed only for a tier-3 click or key', () => {
    const base = { triggers: ['path_outside_root'] as EscalationTrigger[], roots, orgDomains: ['example.com'], taskId: 't', nodeId: 'n' }
    const tier2 = legacyArgsFromGrant({ path: 'a' }, buildGrant({ ...base, tier: 2, method: 'voice' }), accepted, 1)
    expect(tier2).toEqual({ path: 'a', policy: { allowed_tier: 2, triggers: ['path_outside_root'] }, roots, org_domains: ['example.com'] })
    for (const method of ['click', 'key'] as const) {
      expect(legacyArgsFromGrant({ path: 'a' }, buildGrant({ ...base, tier: 3, method }), accepted, 1)).toMatchObject({ confirmed: true, policy: { allowed_tier: 3 } })
    }
    const auto = legacyArgsFromGrant({ path: 'a' }, buildGrant({ ...base, triggers: [], tier: 1, method: 'auto' }), accepted, 1)
    expect(auto).not.toHaveProperty('confirmed')
    // Nothing beyond the tool's own tier and no trigger approved: the tool's default ceiling is already that, and a
    // tier-1 ceiling would refuse a tool that wraps the tier-2 shell.
    expect(auto).not.toHaveProperty('policy')
    const sameAsBase = legacyArgsFromGrant({ path: 'a' }, buildGrant({ ...base, triggers: [], tier: 2, method: 'notify' }), accepted, 2)
    expect(sameAsBase).not.toHaveProperty('policy')
  })

  it('never writes resend_confirmed or bin, and writes only keys the tool declares', () => {
    const grant = buildGrant({ tier: 3, triggers: [], method: 'click', roots, orgDomains: [], taskId: 't', nodeId: 'n' })
    const out = legacyArgsFromGrant({ path: 'a' }, grant, accepted, 1)
    expect(out).not.toHaveProperty('resend_confirmed')
    expect(out).not.toHaveProperty('bin')
    expect(legacyArgsFromGrant({ path: 'a' }, grant, new Set(['path']), 1)).toEqual({ path: 'a' })
    expect(legacyArgsFromGrant({ path: 'a' }, grant, undefined, 1)).toEqual({ path: 'a' })
  })

  it('reaches the tool through the executor, replacing nothing the planner could have set (it cannot set any)', async () => {
    await scratch(async (store) => {
      const invoke = recorder(applied, accepted)
      await runGraph({
        taskId: 't',
        graph: graphOf({ id: 'n', capability: capability('test.fixture.delete', 1, [{ trigger: 'path_outside_root', raise_to: 3 }]), args: { path: '/etc/hosts' } }),
        store,
        invoke,
        policy: { roots, orgDomains: ['example.com'] },
        approvals: [{ nodeId: 'n', method: 'click' }],
      })
      expect(invoke.live()[0]?.args).toEqual({
        path: '/etc/hosts',
        policy: { allowed_tier: 3, triggers: ['path_outside_root'] },
        roots,
        org_domains: ['example.com'],
        confirmed: true,
      })
    })
  })
})

describe('T-024 per-call idempotency keys', () => {
  const key = (input: Partial<Parameters<typeof idempotencyKeyFor>[0]> = {}): string =>
    idempotencyKeyFor({ taskId: 't', nodeId: 'n', args: { a: 1, b: [2, 3] }, tier: 1, ...input })

  it('is a sha256 that is stable, ignores argument order, and changes with task, node, arguments and tier', () => {
    expect(key()).toMatch(/^[0-9a-f]{64}$/)
    expect(key()).toBe(key())
    expect(key({ args: { b: [2, 3], a: 1 } })).toBe(key())
    for (const other of [{ taskId: 'u' }, { nodeId: 'm' }, { args: { a: 2, b: [2, 3] } }, { tier: 2 as const }]) expect(key(other)).not.toBe(key())
  })

  it('two mutating nodes of the same capability in one task get different keys, and neither is the declared one', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      const shell = capability('test.fixture.shell', 1)
      await runGraph({ taskId: 't', graph: graphOf({ id: 'a', capability: shell, args: { command: 'one' } }, { id: 'b', capability: shell, args: { command: 'two' } }), store, invoke, policy: { roots } })
      const keys = invoke.live().map((call) => call.idempotencyKey)
      expect(keys).toHaveLength(2)
      expect(new Set(keys).size).toBe(2)
      expect(keys).not.toContain('test.fixture.shell:declared')
    })
  })

  it('the same node and arguments in two tasks get different keys, so both run', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      const graph = graphOf({ id: 'a', capability: capability('test.fixture.shell', 1), args: { command: 'same' } })
      await runGraph({ taskId: 'one', graph, store, invoke, policy: { roots } })
      await runGraph({ taskId: 'two', graph, store, invoke, policy: { roots } })
      expect(invoke.live()).toHaveLength(2)
      expect(invoke.live()[0]?.idempotencyKey).not.toBe(invoke.live()[1]?.idempotencyKey)
    })
  })

  it('a retry of a timed-out node sends the same key, and so does a resume after an abort', async () => {
    await scratch(async (store) => {
      let attempts = 0
      const retried = recorder((call) => {
        attempts += 1
        return attempts === 1 ? refused('E_TIMEOUT') : applied(call)
      })
      const graph = graphOf({ id: 'a', capability: capability('test.fixture.shell', 1), args: { command: 'x' } })
      await runGraph({ taskId: 'retry', graph, store, invoke: retried, policy: { roots } })
      const keys = retried.live().map((call) => call.idempotencyKey)
      expect(keys).toHaveLength(2)
      expect(keys[0]).toBe(keys[1])

      const controller = new AbortController()
      const first = recorder((call) => {
        controller.abort()
        return applied(call)
      })
      await runGraph({ taskId: 'resume', graph, store, invoke: first, policy: { roots }, signal: controller.signal })
      const second = recorder()
      await runGraph({ taskId: 'resume', graph, store, invoke: second, policy: { roots } })
      const all = [...first.live(), ...second.live()].map((call) => call.idempotencyKey)
      expect(new Set(all).size, 'a replayed node keeps its key').toBe(1)
    })
  })

  it('a node that committed is not invoked again on resume', async () => {
    await scratch(async (store) => {
      const graph = graphOf(
        { id: 'a', capability: capability('test.fixture.shell', 1), args: { command: 'x' } },
        { id: 'b', capability: capability('test.fixture.shell', 1), args: { command: 'y' }, depends_on: ['a'] },
      )
      const controller = new AbortController()
      const first = recorder((call) => {
        if (call.nodeId === 'b') controller.abort()
        return applied(call)
      })
      await runGraph({ taskId: 'job', graph, store, invoke: first, policy: { roots }, signal: controller.signal })
      const second = recorder()
      await runGraph({ taskId: 'job', graph, store, invoke: second, policy: { roots } })
      expect(first.live().filter((call) => call.nodeId === 'a')).toHaveLength(1)
      expect(second.live().filter((call) => call.nodeId === 'a')).toHaveLength(0)
    })
  })
})

describe('T-024 a tool that refuses with a higher required tier raises the node', () => {
  const write = capability('test.fixture.write', 1)

  it('tier 3 holds the node for a click or key: voice cannot approve, nothing else runs, and the hold names the raise', async () => {
    await scratch(async (store) => {
      const invoke = recorder((call) => (call.grant.tier < 3 ? refused('E_DENIED', { required_tier: 3, required_triggers: ['path_outside_root'] }) : applied(call)))
      const result = await runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write, args: { path: 'a' } }), store, invoke, policy: { roots } })
      expect(result.status).toBe('needs_confirmation')
      expect(result.confirmations).toHaveLength(1)
      expect(result.confirmations[0]).toMatchObject({ nodeId: 'n', tier: 3, voiceCanApprove: false, raised: { tier: 3, triggers: ['path_outside_root'] } })
      expect(invoke.live()).toHaveLength(1)
    })
  })

  it('with the raise given back as a floor and a click, the tool is called at tier 3 with the trigger in the grant', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      const result = await runGraph({
        taskId: 't',
        graph: graphOf({ id: 'n', capability: write, args: { path: 'a' } }),
        store,
        invoke,
        policy: { roots },
        floors: new Map([['n', { tier: 3, triggers: ['path_outside_root' as const] }]]),
        approvals: [{ nodeId: 'n', method: 'click' }],
      })
      expect(result.status).toBe('succeeded')
      expect(invoke.live()[0]?.grant).toMatchObject({ tier: 3, method: 'click', triggers: ['path_outside_root'] })
    })
  })

  it('a floor holds the node before any call, and a voice approval of a floor of 3 is refused', async () => {
    await scratch(async (store) => {
      const invoke = recorder()
      const floors = new Map([['n', { tier: 3 as const, triggers: [] as EscalationTrigger[] }]])
      const held = await runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write }), store, invoke, policy: { roots }, floors })
      expect(held.status).toBe('needs_confirmation')
      expect(held.confirmations[0]).toMatchObject({ tier: 3, voiceCanApprove: false })
      expect(invoke.calls).toEqual([])
      await expect(runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write }), store, invoke, policy: { roots }, floors, approvals: [{ nodeId: 'n', method: 'voice' }] })).rejects.toThrow(/tier 3/)
      expect(invoke.calls).toEqual([])
    })
  })

  it('a raise to tier 2 under notify continues with a notify grant; it is not a tier-3 approval', async () => {
    await scratch(async (store) => {
      const invoke = recorder((call) => (call.grant.tier < 2 ? refused('E_DENIED', { required_tier: 2 }) : applied(call)))
      const result = await runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write }), store, invoke, policy: { roots, tier2Mode: 'notify' } })
      expect(result.status).toBe('succeeded')
      expect(result.notifications).toEqual([{ nodeId: 'n', tier: 2 }])
      expect(invoke.live().map((call) => [call.grant.tier, call.grant.method])).toEqual([[1, 'auto'], [2, 'notify']])
    })
  })

  it('a raise to tier 2 under ask holds for a confirmation', async () => {
    await scratch(async (store) => {
      const invoke = recorder(() => refused('E_DENIED', { required_tier: 2 }))
      const result = await runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write }), store, invoke, policy: { roots, tier2Mode: 'ask' } })
      expect(result.status).toBe('needs_confirmation')
      expect(result.confirmations[0]).toMatchObject({ tier: 2, voiceCanApprove: true, raised: { tier: 2 } })
    })
  })

  it('a refusal that names no higher tier or new trigger is an ordinary denial and cannot loop', async () => {
    await scratch(async (store) => {
      const invoke = recorder(() => refused('E_DENIED', { required_tier: 1 }))
      const result = await runGraph({ taskId: 't', graph: graphOf({ id: 'n', capability: write }), store, invoke, policy: { roots } })
      expect(result.status).toBe('failed')
      expect(invoke.live()).toHaveLength(1)
    })
  })
})

describe('T-024 the tier probe', () => {
  const policyContext = { roots, orgDomains: [] as string[], tier2Mode: 'notify' as const }

  function probed(answer: (call: ToolCall) => ToolResult | Promise<ToolResult>, ...nodes: Parameters<typeof graphOf>) {
    const calls: ToolCall[] = []
    const invoke: ToolInvoker = {
      async invoke(call) {
        calls.push(call)
        return answer(call)
      },
    }
    return probeGraph({ taskId: 't', graph: parseGraph(graphOf(...nodes)), context: policyContext, invoke }).then((out) => ({ out, calls }))
  }

  function dry(extra: Record<string, unknown>): ToolResult {
    return ToolResultSchema.parse({ ok: true, dry_run: true, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'dry run', ...extra })
  }

  it('dry-runs a mutating node with a tier-0 auto grant and raises it to the tool tier, merging triggers', async () => {
    const { out, calls } = await probed(() => dry({ required_tier: 3, required_triggers: ['path_outside_root'] }), { id: 'n', capability: capability('test.fixture.write', 1), args: { path: 'a' } })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ dryRun: true, idempotencyKey: null, grant: { tier: 0, method: 'auto', triggers: [], roots, task_id: 't', node_id: 'n' } })
    expect(out.get('n')?.floor).toEqual({ tier: 3, triggers: ['path_outside_root'] })
  })

  it('reads the answer from a dry-run E_DENIED as well', async () => {
    const { out } = await probed(
      () => ToolResultSchema.parse({ ok: false, dry_run: true, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'dry run', error: { code: 'E_DENIED', explanation: 'needs 3', required_tier: 3 } }),
      { id: 'n', capability: capability('test.fixture.write', 1) },
    )
    expect(out.get('n')?.floor).toMatchObject({ tier: 3 })
  })

  it('never lowers the policy tier, and a lower answer leaves no floor', async () => {
    const { out } = await probed(() => dry({ required_tier: 1 }), { id: 'n', capability: capability('test.fixture.write', 1, [{ trigger: 'path_outside_root', raise_to: 3 }]), args: { path: '/etc/hosts' } })
    expect(out.get('n')?.floor).toBeUndefined()
  })

  it('does not probe a read, a node with reserved keys, or a screen-driving tool', async () => {
    const screen = CapabilitySchema.parse({ id: 'test.fixture.click', tier: 1, rungs: ['T4'], dry_run: true, idempotency_key: 'k', tier_escalation: [] })
    const { out, calls } = await probed(
      () => dry({ required_tier: 3 }),
      { id: 'read', capability: capability('test.fixture.read', 0) },
      { id: 'bad', capability: capability('test.fixture.write', 1), args: { policy: {} } },
      { id: 'click', capability: screen },
    )
    expect(calls).toEqual([])
    expect(out.get('read')).toBeUndefined()
    expect(out.get('bad')).toBeUndefined()
    expect(out.get('click')?.note).toMatch(/policy tier stands/)
  })

  it('a probe that fails keeps the policy tier and says so', async () => {
    const thrown = await probed(() => Promise.reject(new Error('boom')), { id: 'n', capability: capability('test.fixture.write', 1) })
    expect(thrown.out.get('n')).toEqual({ note: expect.stringMatching(/policy tier stands/) })
    const unreadable = await probed(() => ({ nonsense: true }) as unknown as ToolResult, { id: 'n', capability: capability('test.fixture.write', 1) })
    expect(unreadable.out.get('n')?.floor).toBeUndefined()
    expect(unreadable.out.get('n')?.note).toBeDefined()
    const refusedWithoutTier = await probed(() => refused('E_DENIED'), { id: 'n', capability: capability('test.fixture.write', 1) })
    expect(refusedWithoutTier.out.get('n')).toEqual({ note: expect.stringMatching(/policy tier stands/) })
  })
})
