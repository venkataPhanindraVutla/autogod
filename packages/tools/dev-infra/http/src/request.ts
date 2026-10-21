import {
  createLogger,
  defineCapability,
  defineTool,
  z,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResult,
} from './deps.js'
import { storeCached, takeCached } from './cache.js'
import { failed, settle, succeeded } from './result.js'
import { bodyShape, publicUrl, redactHeaders } from './shape.js'

export const HttpArgsSchema = z.strictObject({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  url: z.string().min(1).max(2048),
  headers: z.record(z.string(), z.string()).default(() => ({})),
  body: z.string().max(1_000_000).optional(),
  timeout_ms: z.number().int().positive().max(120_000),
})

export type HttpArgs = z.infer<typeof HttpArgsSchema>

/**
 * Tier 2 because any request is an external send. Rung T1 matches the
 * traceability row: this is the typed client, not a curl shell-out (T0).
 * No ESCALATION_TRIGGERS value names a method or a prod host.
 */
export const httpRequestCapability = defineCapability({
  id: 'dev.http.request',
  tier: 2,
  rungs: ['T1'],
  args: HttpArgsSchema as never,
  dry_run: true,
  idempotency_key: 'dev.http.request',
  tier_escalation: [],
})

export interface HttpExchange {
  method: string
  url: string
  headers: Record<string, string>
  body?: string
  signal: AbortSignal
}

export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body: string
}

export interface HttpTransport {
  send(input: HttpExchange): Promise<HttpResponse>
}

/**
 * redirect: 'manual' so an Authorization header is not replayed onto
 * another host. The status is returned as the server sent it.
 */
export function createFetchTransport(fetchImpl: typeof fetch = globalThis.fetch): HttpTransport {
  return {
    async send(input) {
      const response = await fetchImpl(input.url, {
        method: input.method,
        headers: input.headers,
        body: input.method === 'GET' || input.method === 'HEAD' ? undefined : input.body,
        redirect: 'manual',
        signal: input.signal,
      })
      const headers: Record<string, string> = {}
      response.headers.forEach((value, key) => {
        headers[key] = value
      })
      return { status: response.status, headers, body: await response.text() }
    },
  }
}

const cache = new Map<string, { fingerprint: string; result: ToolResult }>()

const NO_UNDO = 'an HTTP request has no general undo'

function headerTooLarge(headers: Record<string, string>): boolean {
  const names = Object.keys(headers)
  if (names.length > 40) return true
  return names.some((name) => name.length > 256 || (headers[name]?.length ?? 0) > 8192)
}

export async function requestHttp(
  input: unknown,
  ctx: ToolContext,
  transport: HttpTransport,
  logger?: Logger,
): Promise<ToolResult> {
  const args = HttpArgsSchema.parse(input)
  const log = logger ?? createLogger()
  const cached = takeCached(cache, ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.kind === 'hit') return cached.result
  const done = (body: ReturnType<typeof failed>, store: boolean, fields?: Record<string, unknown>): ToolResult => {
    const parsed = settle(log, body, fields)
    storeCached(cache, ctx.dryRun, ctx.idempotencyKey, args, parsed, store)
    return parsed
  }
  if (cached.kind === 'conflict') {
    return done(failed(ctx.dryRun, 'E_DENIED', 'idempotency key was already used with different arguments'), false)
  }
  if (headerTooLarge(args.headers)) {
    return done(failed(ctx.dryRun, 'E_UNSUPPORTED', 'a header exceeds the limit'), true)
  }
  if ((args.method === 'GET' || args.method === 'HEAD') && args.body !== undefined) {
    return done(failed(ctx.dryRun, 'E_UNSUPPORTED', 'GET and HEAD do not take a body'), true)
  }

  let url: URL
  try {
    url = new URL(args.url)
  } catch {
    return done(failed(ctx.dryRun, 'E_UNSUPPORTED', 'only http and https URLs are supported'), true)
  }
  if (url.username || url.password) {
    return done(failed(ctx.dryRun, 'E_DENIED', 'credentials in the URL are refused'), true)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return done(failed(ctx.dryRun, 'E_UNSUPPORTED', 'only http and https URLs are supported'), true)
  }

  const before = { method: args.method, url: publicUrl(url), headers: redactHeaders(args.headers) }
  if (ctx.dryRun) {
    return done(succeeded(true, before, { body: bodyShape(args.body) }, 'dry run applies nothing'), true)
  }
  if (!ctx.idempotencyKey) {
    return done(failed(false, 'E_UNSUPPORTED', 'a mutation requires an idempotency key on the call', before), false)
  }
  if (ctx.signal?.aborted) {
    return done(failed(false, 'E_TIMEOUT', 'the deadline elapsed before the response arrived', before), false)
  }

  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  ctx.signal?.addEventListener('abort', onAbort)
  const timer = setTimeout(onAbort, args.timeout_ms)
  try {
    const response = await transport.send({
      method: args.method,
      url: url.toString(),
      headers: args.headers,
      body: args.body,
      signal: controller.signal,
    })
    if (!Number.isInteger(response.status) || typeof response.body !== 'string' || typeof response.headers !== 'object' || response.headers === null) {
      return done(failed(false, 'E_UNSUPPORTED', 'the HTTP call failed', before), true)
    }
    const after = {
      status: response.status,
      headers: redactHeaders(response.headers),
      body: bodyShape(response.body),
    }
    return done(succeeded(false, before, after, NO_UNDO), true, { status: response.status })
  } catch {
    if (controller.signal.aborted) {
      return done(failed(false, 'E_TIMEOUT', 'the deadline elapsed before the response arrived', before), true)
    }
    return done(failed(false, 'E_UNSUPPORTED', 'the HTTP call failed', before), true)
  } finally {
    clearTimeout(timer)
    ctx.signal?.removeEventListener('abort', onAbort)
  }
}

export function createHttpRequest(transport: HttpTransport = createFetchTransport(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: httpRequestCapability.id,
    description: 'Send one typed HTTP request and return a redacted status, headers and body schema.',
    tier: httpRequestCapability.tier,
    rungs: httpRequestCapability.rungs,
    dry_run: httpRequestCapability.dry_run,
    idempotency_key: httpRequestCapability.idempotency_key ?? 'dev.http.request',
    tier_escalation: httpRequestCapability.tier_escalation,
    args: {
      parse(input: unknown): HttpArgs {
        return HttpArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return z.toJSONSchema(HttpArgsSchema) as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      return requestHttp(args, ctx, transport, logger)
    },
  })
}

export const httpRequest = createHttpRequest()
