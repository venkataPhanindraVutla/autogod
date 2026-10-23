import { Readable, Writable } from 'node:stream'
import { assertToolResult } from './contract.js'
import { parseGrant } from './grant.js'
import type { Grant, ToolDefinition, ToolResultBody } from './types.js'

/** Key of the capability metadata block in each tools/list entry's `_meta`. */
export const CAPABILITY_META_KEY = 'omnis/capability'

const MAX_LINE_BYTES = 1_048_576
const PROTOCOL = '2024-11-05'
const SUPPORTED = new Set(['2024-11-05', '2025-03-26'])

interface JsonRpc {
  jsonrpc?: string
  id?: number | string | null
  method?: string
  params?: unknown
}

interface CachedCall {
  argsJson: string
  result: ToolResultBody
}

export interface AttachedToolServer {
  close(): void
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`).join(',')}}`
}

function writeMessage(output: Writable, message: unknown): void {
  output.write(`${JSON.stringify(message)}\n`)
}

function reply(output: Writable, id: number | string | null, result: unknown): void {
  writeMessage(output, { jsonrpc: '2.0', id, result })
}

function fail(output: Writable, id: number | string | null, code: number, message: string): void {
  writeMessage(output, { jsonrpc: '2.0', id, error: { code, message } })
}

function toolError(explanation: string): ToolResultBody {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the call was rejected before it ran',
    error: { code: 'E_UNSUPPORTED', explanation },
  }
}

/**
 * Newline-delimited JSON-RPC, the MCP stdio framing. Arguments are not
 * logged: a thrown handler error is replaced so a secret in the message
 * cannot leave the process on stdout.
 */
export function attachToolServer(options: {
  tools: readonly ToolDefinition[]
  input: Readable
  output: Writable
  serverName?: string
}): AttachedToolServer {
  const byId = new Map<string, ToolDefinition>()
  for (const tool of options.tools) {
    if (byId.has(tool.id)) {
      throw new Error(`duplicate tool id ${tool.id}`)
    }
    byId.set(tool.id, tool)
  }
  const cache = new Map<string, CachedCall>()
  let buffer = ''
  let initialized = false
  let closed = false
  // Calls must not overlap: a second line can arrive before the handler
  // resolves, and the idempotency cache would miss the in-flight call.
  let chain: Promise<void> = Promise.resolve()
  // One controller per request id, made when the line arrives. A cancel is read at once, not behind the chain,
  // so it reaches the call it names while that call runs (or before it starts).
  const controllers = new Map<string | number, AbortController>()

  /** MCP `notifications/cancelled`: true when the line was one (handled here, never queued). */
  function cancelled(line: string): boolean {
    let message: { method?: unknown; params?: { requestId?: unknown } }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return false
    }
    if (message.method !== 'notifications/cancelled') return false
    const requestId = message.params?.requestId
    if (typeof requestId === 'string' || typeof requestId === 'number') controllers.get(requestId)?.abort()
    return true
  }

  function controllerFor(line: string): AbortController | undefined {
    try {
      const id = (JSON.parse(line) as { id?: unknown }).id
      if (typeof id !== 'string' && typeof id !== 'number') return undefined
      const controller = new AbortController()
      controllers.set(id, controller)
      return controller
    } catch {
      return undefined
    }
  }

  function onData(chunk: string): void {
    buffer += chunk
    if (Buffer.byteLength(buffer) > MAX_LINE_BYTES) {
      fail(options.output, null, -32700, 'message too large')
      buffer = ''
      return
    }
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim().length > 0 && !cancelled(line)) {
        const pending = line
        const controller = controllerFor(pending)
        chain = chain
          .then(() => handleLine(pending, controller?.signal))
          .finally(() => {
            for (const [id, entry] of controllers) if (entry === controller) controllers.delete(id)
          })
      }
      newline = buffer.indexOf('\n')
    }
  }

  async function handleLine(line: string, signal: AbortSignal | undefined): Promise<void> {
    let message: JsonRpc
    try {
      message = JSON.parse(line) as JsonRpc
    } catch {
      fail(options.output, null, -32700, 'parse error')
      return
    }
    const id = message.id ?? null
    const isNotification = message.id === undefined
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      if (!isNotification) fail(options.output, id, -32600, 'invalid request')
      return
    }
    try {
      if (message.method === 'initialize') {
        const params = (message.params ?? {}) as { protocolVersion?: string }
        const requested = params.protocolVersion
        if (!requested || !SUPPORTED.has(requested)) {
          fail(
            options.output,
            id,
            -32602,
            `E_UNSUPPORTED: protocol ${requested ?? '(missing)'} is not supported; use ${PROTOCOL}`,
          )
          return
        }
        initialized = true
        reply(options.output, id, {
          protocolVersion: PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: options.serverName ?? 'omnis-tool', version: '0.0.0' },
        })
        return
      }
      if (message.method === 'notifications/initialized') return
      if (!initialized) {
        if (!isNotification) fail(options.output, id, -32600, 'server is not initialized')
        return
      }
      if (message.method === 'ping') {
        reply(options.output, id, {})
        return
      }
      if (message.method === 'tools/list') {
        reply(options.output, id, {
          tools: [...byId.values()].map((tool) => ({
            name: tool.id,
            description: tool.description,
            inputSchema: tool.args.toJSONSchema(),
            // MCP reserves `_meta` for extensions. The launcher validates
            // this block against capability-spec; tools/list alone has no tier.
            _meta: {
              [CAPABILITY_META_KEY]: {
                id: tool.id,
                tier: tool.tier,
                rungs: [...tool.rungs],
                dry_run: tool.dry_run,
                idempotency_key: tool.idempotency_key,
                tier_escalation: tool.tier_escalation.map((rule) => ({ ...rule })),
              },
            },
          })),
        })
        return
      }
      if (message.method === 'tools/call') {
        const result = await callTool(message.params, signal)
        reply(options.output, id, {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: !result.ok,
        })
        return
      }
      if (!isNotification) fail(options.output, id, -32601, `method not found: ${message.method}`)
    } catch {
      if (!isNotification) fail(options.output, id, -32603, 'tool handler failed')
    }
  }

  async function callTool(params: unknown, signal: AbortSignal | undefined): Promise<ToolResultBody> {
    if (typeof params !== 'object' || params === null) {
      return toolError('tools/call params must be an object')
    }
    const body = params as {
      name?: unknown
      arguments?: unknown
      dry_run?: unknown
      idempotency_key?: unknown
      grant?: unknown
    }
    if (typeof body.name !== 'string') return toolError('tools/call is missing a tool name')
    const tool = byId.get(body.name)
    if (!tool) return toolError(`no tool named ${body.name}`)
    const dryRun = body.dry_run === true
    if (body.dry_run !== undefined && typeof body.dry_run !== 'boolean') {
      return toolError('dry_run must be a boolean')
    }
    const idempotencyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key : undefined
    if (tool.tier >= 1 && !dryRun && !idempotencyKey) {
      return toolError('a mutation requires an idempotency key on the call')
    }
    // ADR-0011: the grant is a sibling of the arguments, written by the harness. A malformed one is refused
    // whatever the call; a mutation without one never reaches the tool.
    let grant: Grant | undefined
    if (body.grant !== undefined) {
      grant = parseGrant(body.grant)
      if (!grant) return toolError('the call grant is not valid')
    }
    if (tool.tier >= 1 && !dryRun && !grant) {
      return toolError('a mutation requires a grant on the call')
    }
    let parsed: unknown
    try {
      parsed = tool.args.parse(body.arguments ?? {})
    } catch {
      return toolError(`arguments for ${tool.id} do not match the schema`)
    }
    const argsJson = canonical(parsed)
    // Cancelled while it waited behind another call: it never starts.
    if (signal?.aborted) {
      return {
        ok: false,
        dry_run: dryRun,
        before: null,
        after: null,
        undo_handle: null,
        undo_unavailable_reason: 'the call was cancelled before it ran',
        error: { code: 'E_TIMEOUT', explanation: 'the call was cancelled' },
      }
    }
    if (idempotencyKey) {
      const cached = cache.get(cacheKey(tool.id, dryRun, idempotencyKey))
      if (cached) {
        if (cached.argsJson !== argsJson) {
          return {
            ok: false,
            dry_run: dryRun,
            before: null,
            after: null,
            undo_handle: null,
            undo_unavailable_reason: 'the call was rejected before it ran',
            error: {
              code: 'E_DENIED',
              explanation: 'idempotency key was already used with different arguments',
            },
          }
        }
        return cached.result
      }
    }
    const result = assertToolResult(
      await tool.run(parsed, { dryRun, idempotencyKey, grant, signal }),
    )
    if (dryRun && result.dry_run !== true) {
      return {
        ok: false,
        dry_run: true,
        before: result.before,
        after: null,
        undo_handle: null,
        undo_unavailable_reason: 'dry run applies nothing',
        error: {
          code: 'E_UNSUPPORTED',
          explanation: 'the handler did not return dry_run true, so the call was not treated as applied',
        },
      }
    }
    // Only a success is replayed: a failure (a timeout, a denial that a later grant would pass) must be able to run again.
    if (idempotencyKey && result.ok) {
      cache.set(cacheKey(tool.id, dryRun, idempotencyKey), { argsJson, result })
    }
    return result
  }

  const onDataListener = (chunk: string | Buffer) => onData(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  options.input.setEncoding('utf8')
  options.input.on('data', onDataListener)

  return {
    close() {
      if (closed) return
      closed = true
      options.input.off('data', onDataListener)
    },
  }
}

function cacheKey(id: string, dryRun: boolean, key: string): string {
  return `${id}\0${dryRun ? 'dry' : 'live'}\0${key}`
}
