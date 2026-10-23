import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { OmnisError } from '../errors.js'
import { createId } from '../ids.js'
import { createLogger } from '../logger.js'
import { assertCapabilityContract } from './contract.js'
import { defineTool } from './define-tool.js'
import { exampleEcho } from './example-stub.js'
import { attachToolServer } from './server.js'
import type { ToolResultBody } from './types.js'

interface Rpc {
  id?: number
  result?: {
    tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>
    protocolVersion?: string
    content?: Array<{ text: string }>
    structuredContent?: ToolResultBody
    isError?: boolean
  }
  error?: { code: number; message: string }
}

function session(tools: Parameters<typeof attachToolServer>[0]['tools']) {
  const toServer = new PassThrough()
  const fromServer = new PassThrough()
  const server = attachToolServer({ tools, input: toServer, output: fromServer })
  let buffer = ''
  const lines: string[] = []
  const waiters: Array<(line: string) => void> = []
  fromServer.setEncoding('utf8')
  fromServer.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else lines.push(line)
      newline = buffer.indexOf('\n')
    }
  })
  let nextId = 1
  async function request(method: string, params?: unknown): Promise<Rpc> {
    const id = nextId
    nextId += 1
    const pending = new Promise<string>((resolve) => {
      const queued = lines.shift()
      if (queued !== undefined) resolve(queued)
      else waiters.push(resolve)
    })
    toServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return JSON.parse(await pending) as Rpc
  }
  function notify(method: string, params?: unknown): void {
    toServer.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }
  return { server, request, notify }
}

async function initialize(client: ReturnType<typeof session>): Promise<void> {
  const ready = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'kit-test', version: '0' },
  })
  expect(ready.result?.protocolVersion).toBe('2024-11-05')
  client.notify('notifications/initialized')
}

const GRANT = {
  tier: 1,
  triggers: [],
  method: 'auto',
  roots: ['/work'],
  org_domains: [],
  task_id: 'task-1',
  node_id: 'node-1',
}

/** A mutation that counts applies, fails on demand, and reports the grant it saw. */
function counter(options: { failFirst?: boolean } = {}) {
  const seen: { applies: number; grants: unknown[] } = { applies: 0, grants: [] }
  const tool = defineTool({
    id: 'example.apply',
    description: 'Fixture mutation.',
    tier: 1,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: 'example.apply:declared',
    args: {
      parse(input: unknown) {
        const name = (input as { name?: unknown } | null)?.name
        if (typeof name !== 'string') throw new Error('name required')
        return { name }
      },
      toJSONSchema: () => ({ type: 'object', properties: { name: { type: 'string' } } }),
    },
    async run(args, ctx) {
      seen.grants.push(ctx.grant)
      if (ctx.dryRun) {
        return { ok: true, dry_run: true, before: args, after: null, undo_handle: null, undo_unavailable_reason: 'dry run applies nothing' }
      }
      seen.applies += 1
      if (options.failFirst && seen.applies === 1) {
        return { ok: false, dry_run: false, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'timed out', error: { code: 'E_TIMEOUT', explanation: 'too slow' } }
      }
      return { ok: true, dry_run: false, before: args, after: args, undo_handle: 'undo:1' }
    },
  })
  return { tool, seen }
}

describe('T-002 tool-server kit', () => {
  it('notifications/cancelled aborts the running call it names, and a queued one never starts', async () => {
    const started: string[] = []
    const slow = defineTool({
      id: 'example.wait',
      description: 'Fixture read that waits for its signal.',
      tier: 0,
      rungs: ['T0'],
      dry_run: false,
      idempotency_key: 'example.wait:declared',
      args: { parse: (input: unknown) => input, toJSONSchema: () => ({ type: 'object' }) },
      async run(args, ctx) {
        started.push((args as { name: string }).name)
        await new Promise<void>((resolve) => {
          if (ctx.signal?.aborted) return resolve()
          ctx.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return { ok: false, dry_run: false, before: null, after: null, undo_handle: null, undo_unavailable_reason: 'stopped', error: { code: 'E_TIMEOUT', explanation: `stopped ${String(ctx.signal?.aborted)}` } }
      },
    })
    const client = session([slow])
    await initialize(client)
    // Ids 2 and 3: initialize took 1.
    const first = client.request('tools/call', { name: 'example.wait', arguments: { name: 'first' } })
    const second = client.request('tools/call', { name: 'example.wait', arguments: { name: 'second' } })
    while (started.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    client.notify('notifications/cancelled', { requestId: 3, reason: 'cancelled' })
    client.notify('notifications/cancelled', { requestId: 2, reason: 'cancelled' })
    expect((await first).result?.structuredContent?.error).toEqual({ code: 'E_TIMEOUT', explanation: 'stopped true' })
    expect((await second).result?.structuredContent?.error).toEqual({ code: 'E_TIMEOUT', explanation: 'the call was cancelled' })
    expect(started).toEqual(['first'])
  })

  it('contract helper fails when tier, dry_run or idempotency is missing', () => {
    expect(() => assertCapabilityContract({ dry_run: false, idempotency_key: 'k' })).toThrow(/tier is missing/)
    expect(() => assertCapabilityContract({ tier: 0, idempotency_key: 'k' })).toThrow(/dry_run is missing/)
    expect(() => assertCapabilityContract({ tier: 0, dry_run: false })).toThrow(/idempotency is missing/)
    expect(() =>
      assertCapabilityContract({ tier: 1, dry_run: false, idempotency_key: 'k' }),
    ).toThrow(/mutation must support dry_run/)
  })

  it('example stub passes', () => {
    expect(() => assertCapabilityContract(exampleEcho)).not.toThrow()
    expect(exampleEcho.id).toBe('example.echo')
    expect(exampleEcho.tier).toBe(0)
    expect(exampleEcho.dry_run).toBe(false)
    expect(exampleEcho.idempotency_key).toBe('example.echo:declared')
  })

  it('A define-once capability produces a working MCP server', async () => {
    const tool = exampleEcho
    const client = session([tool])
    await initialize(client)
    const listed = await client.request('tools/list')
    expect(listed.result?.tools).toEqual([
      {
        name: tool.id,
        description: tool.description,
        inputSchema: tool.args.toJSONSchema(),
        _meta: expect.objectContaining({ 'omnis/capability': expect.objectContaining({ id: tool.id }) }),
      },
    ])
    const called = await client.request('tools/call', {
      name: tool.id,
      arguments: { text: 'hello' },
    })
    expect(called.result?.isError).toBe(false)
    expect(called.result?.structuredContent?.ok).toBe(true)
    expect(called.result?.structuredContent?.after).toEqual({ text: 'hello' })
    expect(called.result?.structuredContent?.undo_handle).toBeNull()
    client.server.close()
  })

  it('example.echo returns E_UNSUPPORTED for the unsupported sentinel', async () => {
    const client = session([exampleEcho])
    await initialize(client)
    const called = await client.request('tools/call', {
      name: 'example.echo',
      arguments: { text: 'unsupported' },
    })
    expect(called.result?.isError).toBe(true)
    expect(called.result?.structuredContent?.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'example.echo cannot echo the sentinel "unsupported"',
    })
    client.server.close()
  })

  it('unknown tool call returns an error result and does not throw', async () => {
    const client = session([exampleEcho])
    await initialize(client)
    const called = await client.request('tools/call', { name: 'missing.tool', arguments: {} })
    expect(called.result?.structuredContent?.error?.code).toBe('E_UNSUPPORTED')
    expect(called.result?.structuredContent?.error?.explanation).toContain('missing.tool')
    client.server.close()
  })

  it('rejects a second live call that reuses an idempotency key with different arguments', async () => {
    let applies = 0
    const remove = defineTool({
      id: 'example.remove',
      description: 'Fixture mutation. Counts applies so a replay is visible.',
      tier: 1,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'example.remove:declared',
      args: {
        parse(input: unknown) {
          const path = (input as { path?: unknown } | null)?.path
          if (typeof path !== 'string') throw new Error('path required')
          return { path }
        },
        toJSONSchema: () => ({ type: 'object', properties: { path: { type: 'string' } } }),
      },
      async run(args, ctx) {
        if (ctx.dryRun) {
          return {
            ok: true,
            dry_run: true,
            before: args,
            after: null,
            undo_handle: null,
            undo_unavailable_reason: 'dry run applies nothing',
          }
        }
        applies += 1
        return {
          ok: true,
          dry_run: false,
          before: args,
          after: null,
          undo_handle: 'trash:fixture',
        }
      },
    })
    const client = session([remove])
    await initialize(client)
    const dry = await client.request('tools/call', {
      name: 'example.remove',
      arguments: { path: 'a' },
      dry_run: true,
      idempotency_key: 'same',
    })
    expect(dry.result?.structuredContent?.dry_run).toBe(true)
    expect(applies).toBe(0)
    const first = await client.request('tools/call', {
      name: 'example.remove',
      arguments: { path: 'a' },
      idempotency_key: 'same',
      grant: GRANT,
    })
    const second = await client.request('tools/call', {
      name: 'example.remove',
      arguments: { path: 'a' },
      idempotency_key: 'same',
      grant: GRANT,
    })
    expect(first.result?.structuredContent?.undo_handle).toBe('trash:fixture')
    expect(second.result?.structuredContent?.undo_handle).toBe('trash:fixture')
    expect(applies).toBe(1)
    const conflict = await client.request('tools/call', {
      name: 'example.remove',
      arguments: { path: 'b' },
      idempotency_key: 'same',
      grant: GRANT,
    })
    expect(conflict.result?.structuredContent?.error?.code).toBe('E_DENIED')
    expect(applies).toBe(1)
    client.server.close()
  })

  it('a thrown handler does not copy its message to the client', async () => {
    const tool = defineTool({
      id: 'example.boom',
      description: 'Throws so the server must hide the message.',
      tier: 0,
      rungs: ['T0'],
      dry_run: false,
      idempotency_key: 'example.boom:declared',
      args: {
        parse: (input: unknown) => input,
        toJSONSchema: () => ({ type: 'object' }),
      },
      async run() {
        throw new Error('disk failed sk-shouldnotleak')
      },
    })
    const client = session([tool])
    await initialize(client)
    const called = await client.request('tools/call', { name: 'example.boom', arguments: {} })
    expect(called.error?.message).toBe('tool handler failed')
    expect(JSON.stringify(called)).not.toContain('sk-shouldnotleak')
    client.server.close()
  })

  it('logger redacts secrets and the id helper rejects a bad prefix', () => {
    const lines: string[] = []
    const logger = createLogger((line) => lines.push(line))
    logger.info('tool.call', {
      password: 'hunter2',
      note: 'prefix sk-live-secretvalue and data:image/png;base64,AAAA',
      ref: '{{cred:github}}',
    })
    const blob = lines.join('\n')
    expect(blob).not.toContain('hunter2')
    expect(blob).not.toContain('sk-live-secretvalue')
    expect(blob).not.toContain('data:image/png;base64,AAAA')
    expect(blob).toContain('{{cred:github}}')
    expect(blob).toContain('[redacted]')
    expect(createId('node')).toMatch(/^node_[0-9a-f-]{36}$/)
    expect(() => createId('Bad')).toThrow(OmnisError)
    try {
      createId('Bad')
    } catch (error) {
      expect(error).toBeInstanceOf(OmnisError)
      expect((error as OmnisError).code).toBe('E_UNSUPPORTED')
    }
  })

  describe('ADR-0011 grant and per-call idempotency', () => {
    it('refuses a mutating call that carries no grant, and runs a dry run without one', async () => {
      const { tool, seen } = counter()
      const client = session([tool])
      await initialize(client)
      const live = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k1' })
      expect(live.result?.isError).toBe(true)
      expect(live.result?.structuredContent?.error?.explanation).toMatch(/grant/)
      expect(seen.applies).toBe(0)
      const dry = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, dry_run: true })
      expect(dry.result?.structuredContent?.ok).toBe(true)
      expect(seen.grants).toEqual([undefined])
      client.server.close()
    })

    it('refuses a malformed grant, an unknown grant key and a grant in the arguments is not a grant', async () => {
      const { tool, seen } = counter()
      const client = session([tool])
      await initialize(client)
      for (const grant of [{ ...GRANT, tier: 7 }, { ...GRANT, extra: true }, { ...GRANT, method: 'telepathy' }, { ...GRANT, node_id: '' }, 'yes']) {
        const called = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k', grant })
        expect(called.result?.isError).toBe(true)
      }
      const inArgs = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a', grant: GRANT }, idempotency_key: 'k' })
      expect(inArgs.result?.isError).toBe(true)
      expect(seen.applies).toBe(0)
      client.server.close()
    })

    it('passes the validated grant to the tool context', async () => {
      const { tool, seen } = counter()
      const client = session([tool])
      await initialize(client)
      const called = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k', grant: GRANT })
      expect(called.result?.structuredContent?.ok).toBe(true)
      expect(seen.grants).toEqual([GRANT])
      client.server.close()
    })

    it('does not cache a failure: the same key runs again after a timeout', async () => {
      const { tool, seen } = counter({ failFirst: true })
      const client = session([tool])
      await initialize(client)
      const first = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k', grant: GRANT })
      expect(first.result?.structuredContent?.error?.code).toBe('E_TIMEOUT')
      const second = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k', grant: GRANT })
      expect(second.result?.structuredContent?.ok).toBe(true)
      expect(seen.applies).toBe(2)
      const third = await client.request('tools/call', { name: 'example.apply', arguments: { name: 'a' }, idempotency_key: 'k', grant: GRANT })
      expect(third.result?.structuredContent?.ok).toBe(true)
      expect(seen.applies, 'an ok result is replayed, not applied twice').toBe(2)
      client.server.close()
    })

    it('different per-call keys apply twice, even with different arguments', async () => {
      const { tool, seen } = counter()
      const client = session([tool])
      await initialize(client)
      for (const [name, key] of [['a', 'k1'], ['b', 'k2']] as const) {
        const called = await client.request('tools/call', { name: 'example.apply', arguments: { name }, idempotency_key: key, grant: GRANT })
        expect(called.result?.structuredContent?.ok).toBe(true)
      }
      expect(seen.applies).toBe(2)
      client.server.close()
    })
  })
})
