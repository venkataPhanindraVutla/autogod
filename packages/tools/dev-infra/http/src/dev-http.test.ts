import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { createId, createLogger, ToolResultSchema, type ToolContext } from './deps.js'
import { createHttpRequest, httpRequest, httpRequestCapability, requestHttp, type HttpTransport } from './index.js'

const SECRET = 'plain-secret-t123'

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return { dryRun: false, idempotencyKey: createId('http'), signal: undefined, ...over }
}

function args(over: Record<string, unknown> = {}) {
  return {
    method: 'POST' as const,
    url: `https://example.com/v1?token=${SECRET}`,
    headers: {
      Authorization: `Bearer ${SECRET}`,
      'X-Api-Key': SECRET,
      Cookie: `session=${SECRET}`,
      Accept: 'application/json',
    },
    body: JSON.stringify({ note: SECRET, ok: true }),
    timeout_ms: 1000,
    ...over,
  }
}

describe('T-123 HTTP', () => {
  it('dev.http.request keeps the contract', () => {
    expect(httpRequestCapability.id).toBe('dev.http.request')
    expect(httpRequestCapability.tier).toBe(2)
    expect(httpRequestCapability.rungs).toEqual(['T1'])
    expect(httpRequestCapability.dry_run).toBe(true)
    expect(httpRequestCapability.idempotency_key).toBe('dev.http.request')
    expect(httpRequestCapability.tier_escalation).toEqual([])
    expect(httpRequestCapability.rungs).not.toContain('T5')
    expect(httpRequest.id).toBe('dev.http.request')
    expect(httpRequest.tier).toBe(2)
    expect(createHttpRequest().args.toJSONSchema()).toMatchObject({ type: 'object' })
  })

  it('does not import the harness, the test package, or the shell', () => {
    const names = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(names.length).toBeGreaterThan(0)
    for (const name of names) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/dev-infra\/test/)
      expect(text, name).not.toMatch(/shell\/src/)
      expect(text, name).not.toMatch(/child_process|node-pty|spawn\(/)
    }
  })

  it('auth headers redacted in output', async () => {
    const lines: string[] = []
    let wire: { url: string; headers: Record<string, string>; body?: string } | undefined
    const transport: HttpTransport = {
      async send(input) {
        wire = { url: input.url, headers: input.headers, body: input.body }
        return {
          status: 201,
          headers: { 'Set-Cookie': `session=${SECRET}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ note: SECRET, ok: true, nested: { token: SECRET } }),
        }
      },
    }
    const result = await requestHttp(args(), ctx(), transport, createLogger((line) => lines.push(line)))
    expect(result.ok).toBe(true)
    expect(wire?.headers.Authorization).toBe(`Bearer ${SECRET}`)
    expect(wire?.body).toContain(SECRET)
    const dumped = JSON.stringify(result)
    expect(dumped).not.toContain(SECRET)
    expect(result.before).toMatchObject({
      method: 'POST',
      headers: { authorization: '[redacted]', 'x-api-key': '[redacted]', cookie: '[redacted]', accept: 'application/json' },
    })
    expect(result.after).toMatchObject({
      status: 201,
      headers: { 'set-cookie': '[redacted]', 'content-type': 'application/json' },
      body: { kind: 'json', schema: { note: 'string', ok: 'boolean', nested: { '[redacted]': 'string' } } },
    })
    expect((result.before as { url: string }).url).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)
    ToolResultSchema.parse(result)
  })

  it('failure path: the deadline aborts the HTTP request', async () => {
    let sawAbort = false
    const transport: HttpTransport = {
      send(input) {
        return new Promise((_, reject) => {
          input.signal.addEventListener('abort', () => {
            sawAbort = true
            reject(Object.assign(new Error(`connect ${SECRET}`), { name: 'AbortError' }))
          })
        })
      },
    }
    const result = await requestHttp(args({ timeout_ms: 30, url: 'https://example.com/v1' }), ctx(), transport)
    expect(sawAbort).toBe(true)
    expect(result.error).toEqual({ code: 'E_TIMEOUT', explanation: 'the deadline elapsed before the response arrived' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  it('dry run does not send and a replay does not send twice', async () => {
    let calls = 0
    const transport: HttpTransport = {
      async send() {
        calls += 1
        return { status: 204, headers: {}, body: '' }
      },
    }
    const preview = await requestHttp(args({ url: 'https://example.com/v1' }), ctx({ dryRun: true }), transport)
    expect(preview.dry_run).toBe(true)
    expect(preview.ok).toBe(true)
    expect(calls).toBe(0)
    expect(JSON.stringify(preview)).not.toContain(SECRET)
    const key = createId('http')
    const liveArgs = { method: 'POST' as const, url: 'https://example.com/v1', body: '{"ok":true}', timeout_ms: 1000 }
    const first = await requestHttp(liveArgs, ctx({ idempotencyKey: key }), transport)
    const second = await requestHttp(liveArgs, ctx({ idempotencyKey: key }), transport)
    expect(second).toEqual(first)
    expect(calls).toBe(1)
    const conflict = await requestHttp({ ...liveArgs, body: '{"ok":false}' }, ctx({ idempotencyKey: key }), transport)
    expect(conflict.error?.code).toBe('E_DENIED')
    expect(calls).toBe(1)
  })

  it('failure path: a transport error does not echo the URL or the secret', async () => {
    const transport: HttpTransport = {
      async send() {
        throw new Error(`connect ECONNREFUSED https://user:${SECRET}@example.com/v1`)
      },
    }
    const result = await requestHttp(args({ url: 'https://example.com/v1', timeout_ms: 1000 }), ctx(), transport)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the HTTP call failed' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(JSON.stringify(result)).not.toContain(`user:${SECRET}`)
  })

  it('credentials in the URL are refused and a file URL is unsupported', async () => {
    const transport: HttpTransport = {
      async send() {
        throw new Error('sent')
      },
    }
    const creds = await requestHttp(args({ url: `https://user:${SECRET}@example.com/v1` }), ctx(), transport)
    expect(creds.error).toEqual({ code: 'E_DENIED', explanation: 'credentials in the URL are refused' })
    expect(JSON.stringify(creds)).not.toContain(SECRET)
    const file = await requestHttp(args({ url: 'file:///tmp/omnis-t123' }), ctx(), transport)
    expect(file.error?.code).toBe('E_UNSUPPORTED')
    const get = await requestHttp(args({ method: 'GET', url: 'https://example.com/v1', body: SECRET }), ctx(), transport)
    expect(get.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'GET and HEAD do not take a body' })
    expect(JSON.stringify(get)).not.toContain(SECRET)
  })
})
