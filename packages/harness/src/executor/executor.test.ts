import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CapabilitySchema,
  ToolResultSchema,
  type Capability,
  type ErrorCode,
  type Rung,
  type ToolResult,
} from '@omnis/capability-spec'
import { createLogger } from '@omnis/shared'
import { describe, expect, it } from 'vitest'
import { ExecutorError, openCheckpointStore, runGraph, type ToolCall } from './index.js'

const policy = { roots: ['/tmp/work'], orgDomains: ['example.com'] }

function capability(fields: {
  id: string
  tier: 0 | 1 | 2 | 3
  rungs?: readonly Rung[]
  trigger?: Capability['tier_escalation'][number]['trigger']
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

function applied(after: unknown, undo = 'undo-1'): ToolResult {
  return ToolResultSchema.parse({
    ok: true,
    dry_run: false,
    before: after,
    after,
    undo_handle: undo,
  })
}

function preview(before: unknown): ToolResult {
  return ToolResultSchema.parse({
    ok: true,
    dry_run: true,
    before,
    after: before,
    undo_handle: null,
    undo_unavailable_reason: 'dry run does not apply',
  })
}

function failed(code: ErrorCode, explanation: string): ToolResult {
  return ToolResultSchema.parse({
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'not applied',
    error: { code, explanation },
  })
}

function tempDir(): { dir: string; dbPath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-executor-'))
  return { dir, dbPath: path.join(dir, 'tasks.sqlite') }
}

async function runCase(
  graph: unknown,
  invoke: (call: ToolCall) => Promise<ToolResult>,
  extra: Partial<Parameters<typeof runGraph>[0]> = {},
) {
  const { dir, dbPath } = tempDir()
  const store = openCheckpointStore(dbPath)
  const lines: string[] = []
  const taskId = extra.taskId ?? 'task-1'
  try {
    const result = await runGraph({
      graph,
      store,
      invoke: { invoke },
      policy,
      backoffMs: 0,
      log: createLogger((line) => lines.push(line)),
      ...extra,
      taskId,
    })
    return { result, lines, snapshot: store.load(taskId), file: readFileSync(dbPath) }
  } finally {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('T-007 task graph and durable executor', () => {
  it('Killing the daemon mid-graph resumes at the last checkpoint', async () => {
    const { dir, dbPath } = tempDir()
    const store = openCheckpointStore(dbPath)
    const graph = {
      nodes: [
        { id: 'a', capability: capability({ id: 'test.fixture.read_a', tier: 0 }), args: { path: '/tmp/work/a.txt' } },
        {
          id: 'b',
          capability: capability({ id: 'test.fixture.read_b', tier: 0 }),
          args: { path: '/tmp/work/b.txt' },
          depends_on: ['a'],
        },
        {
          id: 'c',
          capability: capability({ id: 'test.fixture.read_c', tier: 0 }),
          args: { path: '/tmp/work/c.txt' },
          depends_on: ['b'],
        },
      ],
    }
    const firstCalls: string[] = []
    let markEntered: () => void = () => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const controller = new AbortController()
    const running = runGraph({
      taskId: 'job',
      graph,
      store,
      policy,
      backoffMs: 0,
      signal: controller.signal,
      invoke: {
        async invoke(call) {
          firstCalls.push(call.nodeId)
          if (call.nodeId !== 'b') return applied({ ok: true })
          markEntered()
          await new Promise<void>((resolve) => {
            if (call.signal.aborted) {
              resolve()
              return
            }
            call.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          throw new Error('daemon killed')
        },
      },
    })
    await entered
    controller.abort()
    const first = await running
    expect(first.status).toBe('aborted')
    expect(firstCalls).toEqual(['a', 'b'])
    expect(store.load('job').nodes.map((node) => node.nodeId)).toEqual(['a'])
    expect(store.load('job').status).toBe('aborted')
    store.close()

    const resumed: string[] = []
    const store2 = openCheckpointStore(dbPath)
    try {
      const second = await runGraph({
        taskId: 'job',
        graph,
        store: store2,
        policy,
        backoffMs: 0,
        invoke: {
          async invoke(call) {
            resumed.push(call.nodeId)
            return applied({ ok: true })
          },
        },
      })
      expect(second.status).toBe('succeeded')
      expect(resumed).toEqual(['b', 'c'])
    } finally {
      store2.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a postcondition passes on a match, fails on a differing value, and is unverified when the field is absent', async () => {
    const run = (after: unknown) => {
      const calls: string[] = []
      return runCase(
        {
          nodes: [
            {
              id: 'set',
              capability: capability({ id: 'native.display.set_brightness', tier: 1 }),
              args: { value: 50 },
              postcondition: { field: 'brightness', equals: 50 },
            },
          ],
        },
        async (call) => {
          calls.push(call.nodeId)
          return applied(after)
        },
        { replan: () => Promise.resolve(null) },
      ).then((outcome) => ({ ...outcome, calls }))
    }

    const pass = await run({ brightness: 50 })
    expect(pass.result.status).toBe('succeeded')
    expect(pass.lines.join('\n')).not.toContain('postcondition_unverified')

    const differs = await run({ brightness: 0 })
    expect(differs.result.status).toBe('failed')
    expect(differs.calls).toHaveLength(2)

    const absent = await run({ percent: 80 })
    expect(absent.result.status).toBe('succeeded')
    expect(absent.calls).toHaveLength(1)
    expect(absent.snapshot.nodes).toMatchObject([{ nodeId: 'set', status: 'succeeded' }])
    const note = absent.lines.filter((line) => line.includes('executor.node.postcondition_unverified'))
    expect(note).toHaveLength(1)
    expect(note[0]).toContain('brightness')
    expect(note[0]).not.toContain('80')
    expect(absent.lines.join('\n')).not.toContain('executor.node.retry')
  })

  it('failed postcondition retries then calls the re-plan hook', async () => {
    const calls: Array<{ nodeId: string; key: string | null; rung: Rung }> = []
    const sleeps: number[] = []
    let invokesAtHook = -1
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'read',
            capability: capability({ id: 'files.search.query', tier: 0 }),
            args: { path: '/tmp/work/a.txt' },
            postcondition: { field: 'ok', equals: true },
          },
          {
            id: 'set',
            capability: capability({ id: 'native.display.set_brightness', tier: 1 }),
            args: { value: 50 },
            depends_on: ['read'],
            postcondition: { field: 'brightness', equals: 50 },
          },
        ],
      },
      async (call) => {
        calls.push({ nodeId: call.nodeId, key: call.idempotencyKey, rung: call.rung })
        if (call.nodeId === 'read') return applied({ ok: true })
        return applied({ brightness: 0 })
      },
      {
        sleep: async (ms) => {
          sleeps.push(ms)
        },
        replan: (request) => {
          invokesAtHook = calls.filter((call) => call.nodeId === 'set').length
          expect(request.failedNodeId).toBe('set')
          expect(request.reason).toBe('postcondition')
          expect(request.errorCode).toBeNull()
          expect(request.completedNodeIds).toEqual(['read'])
          expect(request.remainingNodeIds).toEqual(['set'])
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(result.replanCount).toBe(1)
    expect(invokesAtHook).toBe(2)
    expect(calls.filter((call) => call.nodeId === 'read')).toHaveLength(1)
    expect(calls.filter((call) => call.nodeId === 'set').map((call) => call.rung)).toEqual(['T0', 'T0'])
    // ADR-0011: the key is per call (task, node, arguments, tier), not the capability's static metadata key,
    // and the retry of the same node sends the same one.
    const setKeys = calls.filter((call) => call.nodeId === 'set').map((call) => call.key)
    expect(setKeys.every((key) => key !== null && /^[0-9a-f]{64}$/.test(key))).toBe(true)
    expect(new Set(setKeys).size).toBe(1)
    expect(setKeys[0]).not.toBe('native.display.set_brightness:once')
    expect(sleeps).toEqual([0])
  })

  it('independent nodes run concurrently', async () => {
    let active = 0
    let maxActive = 0
    let release: () => void = () => {}
    const both = new Promise<void>((resolve) => {
      release = resolve
    })
    const run = runCase(
      {
        nodes: [
          { id: 'left', capability: capability({ id: 'test.fixture.read_left', tier: 0 }), args: { path: '/tmp/work/l.txt' } },
          { id: 'right', capability: capability({ id: 'test.fixture.read_right', tier: 0 }), args: { path: '/tmp/work/r.txt' } },
        ],
      },
      async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        if (active === 2) release()
        await both
        active -= 1
        return applied({ ok: true })
      },
    )
    const outcome = await new Promise<Awaited<typeof run>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('independent nodes did not overlap')), 1000)
      run.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error: unknown) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
    expect(outcome.result.status).toBe('succeeded')
    expect(maxActive).toBe(2)
  })

  it('failed postcondition retries then escalates the rung before the re-plan hook', async () => {
    const rungs: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'set',
            capability: capability({ id: 'native.display.set_brightness', tier: 1, rungs: ['T0', 'T1'] }),
            args: { value: 50 },
            postcondition: { field: 'brightness', equals: 50 },
            rung_preference: 'T1',
          },
        ],
      },
      async (call) => {
        rungs.push(call.rung)
        return applied({ brightness: 0 })
      },
      {
        replan: (request) => {
          expect(rungs).toEqual(['T0', 'T0', 'T1', 'T1'])
          expect(request.reason).toBe('postcondition')
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(result.replanCount).toBe(1)
    expect(rungs[0]).toBe('T0')
  })

  it('E_DENIED does not retry and calls the re-plan hook', async () => {
    const calls: string[] = []
    const { result, lines, file } = await runCase(
      {
        nodes: [
          {
            id: 'wipe',
            capability: capability({ id: 'test.fixture.remove', tier: 1 }),
            args: { path: '/tmp/work/a.txt' },
          },
        ],
      },
      async (call) => {
        calls.push(call.nodeId)
        return failed('E_DENIED', 'SENTINEL_PASSWORD permission denied')
      },
      {
        replan: (request) => {
          expect(request.reason).toBe('denied')
          expect(request.errorCode).toBe('E_DENIED')
          expect(calls).toEqual(['wipe'])
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(calls).toEqual(['wipe'])
    expect(lines.join('\n')).not.toContain('SENTINEL_PASSWORD')
    expect(file.includes(Buffer.from('SENTINEL_PASSWORD'))).toBe(false)
    expect(JSON.stringify(result)).not.toContain('SENTINEL_PASSWORD')
  })

  it('E_PARTIAL calls the re-plan hook without a second apply', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [
          { id: 'batch', capability: capability({ id: 'files.crud.rename_batch', tier: 1 }), args: { path: '/tmp/work' } },
        ],
      },
      async () => {
        calls.push('batch')
        return failed('E_PARTIAL', 'stopped after the first item')
      },
      {
        replan: (request) => {
          expect(request.errorCode).toBe('E_PARTIAL')
          expect(calls).toHaveLength(1)
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(calls).toHaveLength(1)
  })

  it('E_TIMEOUT retries then calls the re-plan hook', async () => {
    const calls: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [{ id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } }],
      },
      async (call) => {
        calls.push(call.rung)
        return failed('E_TIMEOUT', 'deadline elapsed')
      },
      {
        replan: (request) => {
          expect(request.reason).toBe('timeout')
          expect(calls).toEqual(['T0', 'T0'])
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
  })

  it('E_UNSUPPORTED escalates the rung and does not retry the same rung', async () => {
    const calls: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'bright',
            capability: capability({ id: 'native.display.set_brightness', tier: 1, rungs: ['T0', 'T2'] }),
            args: { value: 40 },
            postcondition: { field: 'brightness', equals: 40 },
          },
        ],
      },
      async (call) => {
        calls.push(call.rung)
        if (call.rung === 'T0') return failed('E_UNSUPPORTED', 'no os api')
        return applied({ brightness: 40 })
      },
    )
    expect(result.status).toBe('succeeded')
    expect(calls).toEqual(['T0', 'T2'])
    expect(result.outcomes[0]?.rung).toBe('T2')
  })

  it('E_UNSUPPORTED with no higher rung calls the re-plan hook once', async () => {
    let calls = 0
    const { result } = await runCase(
      {
        nodes: [{ id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } }],
      },
      async () => {
        calls += 1
        return failed('E_UNSUPPORTED', 'missing on this os')
      },
      {
        replan: (request) => {
          expect(request.reason).toBe('unsupported')
          expect(calls).toBe(1)
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(calls).toBe(1)
  })

  it('a thrown tool error calls the re-plan hook without echoing the message', async () => {
    const { result, lines, file } = await runCase(
      {
        nodes: [{ id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } }],
      },
      async () => {
        throw new Error('SENTINEL_PASSWORD from the tool')
      },
      {
        replan: (request) => {
          expect(request.reason).toBe('invoke_failed')
          expect(request.errorCode).toBeNull()
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(lines.join('\n')).not.toContain('SENTINEL_PASSWORD')
    expect(file.includes(Buffer.from('SENTINEL_PASSWORD'))).toBe(false)
    expect(JSON.stringify(result)).not.toContain('SENTINEL_PASSWORD')
  })

  it('failed precondition does not act', async () => {
    const dryRuns: boolean[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'set',
            capability: capability({ id: 'files.crud.run', tier: 1 }),
            args: { path: '/tmp/work/a.txt' },
            precondition: { field: 'exists', equals: true },
          },
        ],
      },
      async (call) => {
        dryRuns.push(call.dryRun)
        if (!call.dryRun) throw new Error('acted')
        return preview({ exists: false })
      },
      {
        replan: (request) => {
          expect(request.reason).toBe('precondition')
          return Promise.resolve(null)
        },
      },
    )
    expect(result.status).toBe('failed')
    expect(dryRuns).toEqual([true, true])
  })

  it('a precondition field the tool does not report is unverified, not a failure', async () => {
    const calls: boolean[] = []
    const { result, lines } = await runCase(
      {
        nodes: [
          {
            id: 'set',
            capability: capability({ id: 'files.crud.run', tier: 1 }),
            args: { path: '/tmp/work/a.txt' },
            precondition: { field: 'file_is_ready', equals: true },
          },
        ],
      },
      async (call) => {
        calls.push(call.dryRun)
        return call.dryRun ? preview({ exists: true }) : applied({ exists: true })
      },
      { replan: () => Promise.resolve(null) },
    )
    expect(result.status).toBe('succeeded')
    expect(calls).toEqual([true, false])
    const note = lines.filter((line) => line.includes('executor.node.precondition_unverified'))
    expect(note).toHaveLength(1)
    expect(note[0]).toContain('file_is_ready')
  })

  it('re-plan hook result runs only the remaining subgraph', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [
          { id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } },
          {
            id: 'set',
            capability: capability({ id: 'native.display.set_brightness', tier: 1 }),
            args: { value: 50 },
            depends_on: ['read'],
            postcondition: { field: 'brightness', equals: 50 },
          },
        ],
      },
      async (call) => {
        calls.push(call.nodeId)
        if (call.nodeId === 'set') return applied({ brightness: 0 })
        return applied({ ok: true })
      },
      {
        replan: () =>
          Promise.resolve({
            nodes: [
              { id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } },
              { id: 'alt', capability: capability({ id: 'test.fixture.read_alt', tier: 0 }), args: { path: '/tmp/work/b.txt' } },
            ],
          }),
      },
    )
    expect(result.status).toBe('succeeded')
    expect(result.replanCount).toBe(1)
    expect(calls.filter((id) => id === 'read')).toEqual(['read'])
    expect(calls.filter((id) => id === 'set')).toHaveLength(2)
    expect(calls.filter((id) => id === 'alt')).toEqual(['alt'])
  })

  it('whole-graph pass before the first node runs', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [
          { id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } },
          { id: 'wipe', capability: capability({ id: 'test.fixture.remove', tier: 3 }), args: { path: '/tmp/work/a.txt' } },
        ],
      },
      async (call) => {
        calls.push(call.nodeId)
        return applied({ ok: true })
      },
    )
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations.map((item) => item.nodeId)).toEqual(['wipe'])
    expect(result.confirmations[0]?.voiceCanApprove).toBe(false)
    expect(calls).toEqual([])
  })

  it('tier 3 voice approval runs nothing', async () => {
    const calls: string[] = []
    await expect(
      runCase(
        {
          nodes: [{ id: 'wipe', capability: capability({ id: 'test.fixture.remove', tier: 3 }), args: { path: '/tmp/work/a.txt' } }],
        },
        async (call) => {
          calls.push(call.nodeId)
          return applied({ ok: true })
        },
        { approvals: [{ nodeId: 'wipe', method: 'voice' }] },
      ),
    ).rejects.toThrow(ExecutorError)
    await expect(
      runCase(
        {
          nodes: [{ id: 'wipe', capability: capability({ id: 'test.fixture.remove', tier: 3 }), args: { path: '/tmp/work/a.txt' } }],
        },
        async () => applied({ ok: true }),
        { approvals: [{ nodeId: 'wipe', method: 'voice' }] },
      ),
    ).rejects.toThrow('tier 3 approval requires a click or a key press')
    expect(calls).toEqual([])
  })

  it('a click approves tier 3 and voice approves tier 2 ask', async () => {
    const tier3 = await runCase(
      {
        nodes: [{ id: 'wipe', capability: capability({ id: 'test.fixture.remove', tier: 3 }), args: { path: '/tmp/work/a.txt' } }],
      },
      async () => applied({ ok: true }),
      { approvals: [{ nodeId: 'wipe', method: 'click' }] },
    )
    expect(tier3.result.status).toBe('succeeded')

    const tier2 = await runCase(
      {
        nodes: [{ id: 'send', capability: capability({ id: 'comms.email.send', tier: 2 }), args: { to: 'ada@example.com' } }],
      },
      async () => applied({ ok: true }),
      { approvals: [{ nodeId: 'send', method: 'voice' }], policy: { ...policy, tier2Mode: 'ask' } },
    )
    expect(tier2.result.status).toBe('succeeded')
    expect(tier2.result.confirmations).toEqual([])
  })

  it('tier 2 ask without approval runs nothing and voice may approve', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [{ id: 'send', capability: capability({ id: 'comms.email.send', tier: 2 }), args: { to: 'ada@example.com' } }],
      },
      async (call) => {
        calls.push(call.nodeId)
        return applied({ ok: true })
      },
      { policy: { ...policy, tier2Mode: 'ask' } },
    )
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations[0]?.voiceCanApprove).toBe(true)
    expect(result.confirmations[0]?.tier).toBe(2)
    expect(calls).toEqual([])
  })

  it('arguments cannot lower a tier', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'wipe',
            capability: capability({ id: 'test.fixture.remove', tier: 3 }),
            args: { path: '/tmp/work/a.txt', tier: 0 },
            risk_tier: 0,
          },
        ],
      },
      async (call) => {
        calls.push(call.nodeId)
        return applied({ ok: true })
      },
    )
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations[0]?.tier).toBe(3)
    expect(calls).toEqual([])
  })

  it('a glob delete escalates before any node runs', async () => {
    const calls: string[] = []
    const { result } = await runCase(
      {
        nodes: [
          { id: 'read', capability: capability({ id: 'files.search.query', tier: 0 }), args: { path: '/tmp/work/a.txt' } },
          {
            id: 'wipe',
            capability: capability({ id: 'test.fixture.remove', tier: 1, trigger: 'glob_delete', raiseTo: 3 }),
            args: { path: '/tmp/work/*' },
          },
        ],
      },
      async (call) => {
        calls.push(call.nodeId)
        return applied({ ok: true })
      },
    )
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations[0]?.tier).toBe(3)
    expect(result.confirmations[0]?.voiceCanApprove).toBe(false)
    expect(calls).toEqual([])
  })

  it('T5 does not run on a voice approval', async () => {
    const calls: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'click',
            capability: capability({ id: 'native.gui.press', tier: 2, rungs: ['T5'] }),
            args: { target: '/tmp/work/button' },
          },
        ],
      },
      async (call) => {
        calls.push(call.rung)
        return applied({ ok: true })
      },
      { approvals: [{ nodeId: 'click', method: 'voice' }], policy: { ...policy, tier2Mode: 'ask' } },
    )
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations[0]?.tier).toBe(3)
    expect(result.confirmations[0]?.voiceCanApprove).toBe(false)
    expect(calls).toEqual([])
  })

  it('T5 raises the tier by one and runs after a click', async () => {
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'click',
            capability: capability({ id: 'native.gui.press', tier: 2, rungs: ['T5'] }),
            args: { target: '/tmp/work/button' },
          },
        ],
      },
      async () => applied({ ok: true }),
      { approvals: [{ nodeId: 'click', method: 'click' }], policy: { ...policy, tier2Mode: 'ask' } },
    )
    expect(result.status).toBe('succeeded')
    expect(result.outcomes[0]?.tier).toBe(3)
    expect(result.outcomes[0]?.rung).toBe('T5')
  })

  it('T5 raise from tier 1 asks before the call', async () => {
    const calls: Rung[] = []
    const { result, snapshot } = await runCase(
      {
        nodes: [
          {
            id: 'bright',
            capability: capability({ id: 'native.display.set_brightness', tier: 1, rungs: ['T0', 'T5'] }),
            args: { value: 40 },
          },
        ],
      },
      async (call) => {
        calls.push(call.rung)
        if (call.rung === 'T5') return applied({ brightness: 40 })
        return failed('E_UNSUPPORTED', 'no os api')
      },
      { policy: { ...policy, tier2Mode: 'ask' } },
    )
    expect(calls).toEqual(['T0'])
    expect(result.status).toBe('needs_confirmation')
    expect(result.confirmations[0]?.tier).toBe(2)
    expect(result.confirmations[0]?.voiceCanApprove).toBe(true)
    expect(snapshot.nodes.some((node) => node.status === 'succeeded')).toBe(false)
  })

  it('T5 raise from tier 1 runs after a voice approval', async () => {
    const calls: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'bright',
            capability: capability({ id: 'native.display.set_brightness', tier: 1, rungs: ['T0', 'T5'] }),
            args: { value: 40 },
          },
        ],
      },
      async (call) => {
        calls.push(call.rung)
        if (call.rung === 'T5') return applied({ brightness: 40 })
        return failed('E_UNSUPPORTED', 'no os api')
      },
      {
        approvals: [{ nodeId: 'bright', method: 'voice' }],
        policy: { ...policy, tier2Mode: 'ask' },
      },
    )
    expect(calls).toEqual(['T0', 'T5'])
    expect(result.status).toBe('succeeded')
    expect(result.outcomes[0]?.tier).toBe(2)
    expect(result.outcomes[0]?.rung).toBe('T5')
  })

  it('T5 raise from tier 1 notifies at tier 2', async () => {
    const calls: Rung[] = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'bright',
            capability: capability({ id: 'native.display.set_brightness', tier: 1, rungs: ['T0', 'T5'] }),
            args: { value: 40 },
          },
        ],
      },
      async (call) => {
        calls.push(call.rung)
        if (call.rung === 'T5') return applied({ brightness: 40 })
        return failed('E_UNSUPPORTED', 'no os api')
      },
      { policy: { ...policy, tier2Mode: 'notify' } },
    )
    expect(calls).toEqual(['T0', 'T5'])
    expect(result.status).toBe('succeeded')
    expect(result.notifications).toContainEqual({ nodeId: 'bright', tier: 2 })
  })

  it('T5 raise from tier 2 to tier 3 rejects voice and accepts click or key', async () => {
    const graph = {
      nodes: [
        {
          id: 'press',
          capability: capability({ id: 'native.gui.press', tier: 2, rungs: ['T0', 'T5'] }),
          args: { target: '/tmp/work/button' },
        },
      ],
    }
    const attempt = async (method: 'voice' | 'click' | 'key') => {
      const calls: Rung[] = []
      const { result, snapshot } = await runCase(
        graph,
        async (call) => {
          calls.push(call.rung)
          if (call.rung === 'T5') return applied({ ok: true })
          return failed('E_UNSUPPORTED', 'no os api')
        },
        { approvals: [{ nodeId: 'press', method }], policy: { ...policy, tier2Mode: 'ask' } },
      )
      return { calls, result, snapshot }
    }
    const voice = await attempt('voice')
    expect(voice.calls).toEqual(['T0'])
    expect(voice.result.status).toBe('needs_confirmation')
    expect(voice.result.confirmations[0]?.tier).toBe(3)
    expect(voice.result.confirmations[0]?.voiceCanApprove).toBe(false)
    expect(voice.snapshot.nodes.some((node) => node.status === 'succeeded')).toBe(false)
    const click = await attempt('click')
    expect(click.calls).toEqual(['T0', 'T5'])
    expect(click.result.status).toBe('succeeded')
    const key = await attempt('key')
    expect(key.calls).toEqual(['T0', 'T5'])
    expect(key.result.status).toBe('succeeded')
  })

  it('GUI rungs do not run concurrently', async () => {
    let active = 0
    let maxActive = 0
    const { result } = await runCase(
      {
        nodes: [
          { id: 'left', capability: capability({ id: 'native.gui.press_left', tier: 0, rungs: ['T5'] }), args: {} },
          { id: 'right', capability: capability({ id: 'native.gui.press_right', tier: 0, rungs: ['T4'] }), args: {} },
        ],
      },
      async () => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((resolve) => setTimeout(resolve, 30))
        active -= 1
        return applied({ ok: true })
      },
    )
    expect(result.status).toBe('succeeded')
    expect(maxActive).toBe(1)
  })

  it('secret file body and screenshot are absent from the log and the checkpoint', async () => {
    const { lines, file, result } = await runCase(
      {
        nodes: [
          {
            id: 'read',
            capability: capability({ id: 'files.search.query', tier: 0 }),
            args: {
              path: '/tmp/work/a.txt',
              password: 'SENTINEL_PASSWORD',
              screenshot: 'data:image/png;base64,SENTINEL_SCREENSHOT',
              file_body: 'SENTINEL_FILE_BODY',
            },
            postcondition: { field: 'value', equals: 1 },
          },
        ],
      },
      async () =>
        applied({
          value: 1,
          file_body: 'SENTINEL_FILE_BODY',
          screenshot: 'data:image/png;base64,SENTINEL_SCREENSHOT',
        }),
    )
    expect(result.status).toBe('succeeded')
    const logs = lines.join('\n')
    for (const sentinel of ['SENTINEL_PASSWORD', 'SENTINEL_SCREENSHOT', 'SENTINEL_FILE_BODY']) {
      expect(logs).not.toContain(sentinel)
      expect(file.includes(Buffer.from(sentinel))).toBe(false)
    }
  })

  it('an invalid graph does not echo a secret and does not call a tool', async () => {
    const calls: string[] = []
    const error = await runCase(
      { nodes: [{ id: '', args: { password: 'SENTINEL_PASSWORD' } }] },
      async () => {
        calls.push('called')
        return applied({ ok: true })
      },
    ).then(
      () => null,
      (caught: unknown) => caught,
    )
    expect(error).toBeInstanceOf(ExecutorError)
    expect(String(error)).not.toContain('SENTINEL_PASSWORD')
    expect(calls).toEqual([])
  })

  it('a cycle is rejected before any call', async () => {
    const calls: string[] = []
    await expect(
      runCase(
        {
          nodes: [
            {
              id: 'a',
              capability: capability({ id: 'test.fixture.read_a', tier: 0 }),
              args: {},
              depends_on: ['b'],
            },
            {
              id: 'b',
              capability: capability({ id: 'test.fixture.read_b', tier: 0 }),
              args: {},
              depends_on: ['a'],
            },
          ],
        },
        async () => {
          calls.push('called')
          return applied({ ok: true })
        },
      ),
    ).rejects.toThrow('task graph has a cycle')
    expect(calls).toEqual([])
  })

  it('rung preference does not skip a lower rung and rollback is not invoked', async () => {
    const calls: Array<{ id: string; rung: Rung }> = []
    const { result } = await runCase(
      {
        nodes: [
          {
            id: 'read',
            capability: capability({ id: 'files.search.query', tier: 0, rungs: ['T0', 'T5'] }),
            args: { path: '/tmp/work/a.txt' },
            rung_preference: 'T5',
            rollback: 'files.restore',
          },
        ],
      },
      async (call) => {
        calls.push({ id: call.capabilityId, rung: call.rung })
        return applied({ ok: true })
      },
    )
    expect(result.status).toBe('succeeded')
    expect(calls).toEqual([{ id: 'files.search.query', rung: 'T0' }])
  })

  it('a failed task does not apply again on resume', async () => {
    const { dir, dbPath } = tempDir()
    const store = openCheckpointStore(dbPath)
    const graph = {
      nodes: [{ id: 'wipe', capability: capability({ id: 'test.fixture.remove', tier: 1 }), args: { path: '/tmp/work/a.txt' } }],
    }
    let calls = 0
    try {
      const first = await runGraph({
        taskId: 'job',
        graph,
        store,
        policy,
        backoffMs: 0,
        invoke: {
          async invoke() {
            calls += 1
            return failed('E_DENIED', 'no')
          },
        },
        replan: () => Promise.resolve(null),
      })
      expect(first.status).toBe('failed')
      const second = await runGraph({
        taskId: 'job',
        graph,
        store,
        policy,
        backoffMs: 0,
        invoke: {
          async invoke() {
            calls += 1
            return applied({ ok: true })
          },
        },
      })
      expect(second.status).toBe('failed')
      expect(calls).toBe(1)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('executor source does not import a model sdk or a tool package', () => {
    const dir = import.meta.dirname
    const names = ['errors.ts', 'graph.ts', 'store.ts', 'run.ts', 'index.ts']
    const banned = /openai|@openai|ModelGateway|anthropic|@omnis\/tools|packages\/tools/
    for (const name of names) {
      const text = readFileSync(path.join(dir, name), 'utf8')
      expect(text, name).not.toMatch(banned)
    }
  })
})
