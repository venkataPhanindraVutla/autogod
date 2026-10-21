import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createLogger } from '../../../../shared/src/index.js'
import { httpRequestCapability, requestHttp, type HttpTransport } from './index.js'

const SECRET = 'Bearer super-secret-token-value'
const BODY_SECRET = 'sk-supersecretvalue'

function ctx(idempotencyKey: string | undefined, dryRun = false) {
  return { dryRun, idempotencyKey, signal: undefined }
}

describe('T-123 HTTP', () => {
  it('dev.http.request keeps the capability contract', () => {
    expect(httpRequestCapability).toMatchObject({
      id: 'dev.http.request',
      tier: 2,
      rungs: ['T1'],
      dry_run: true,
      idempotency_key: 'dev.http.request',
      tier_escalation: [],
    })
  })

  it('does not import the harness, the shell, or the test package', () => {
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/dev-infra\/shell/)
      expect(text, name).not.toMatch(/dev-infra\/test/)
      expect(text, name).not.toMatch(/child_process/)
      expect(text, name).not.toMatch(/executeShell/)
    }
  })

  it('auth headers redacted in output', async () => {
    const lines: string[] = []
    let seen = ''
    const transport: HttpTransport = {
      async send(input) {
        seen = input.headers.Authorization ?? ''
        return {
          status: 201,
          headers: { Authorization: SECRET, 'set-cookie': 'session=super-secret-token-value', 'content-type': 'application/json' },
          body: JSON.stringify({ token: BODY_SECRET, name: 'ada' }),
        }
      },
    }
    const result = await requestHttp(
      {
        method: 'POST',
        url: 'http://127.0.0.1:9/v1/users?token=super-secret-token-value',
        headers: { Authorization: SECRET },
        body: JSON.stringify({ token: BODY_SECRET }),
        timeout_ms: 1000,
      },
      ctx('http-redact'),
      transport,
      createLogger((line) => lines.push(line)),
    )
    expect(seen).toBe(SECRET)
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({
      status: 201,
      headers: { authorization: '[redacted]', 'set-cookie': '[redacted]' },
      body: { kind: 'json', schema: { '[redacted]': 'string', name: 'string' } },
    })
    const dumped = `${JSON.stringify(result)}\n${lines.join('\n')}`
    expect(dumped).not.toContain('super-secret-token-value')
    expect(dumped).not.toContain(BODY_SECRET)
    expect(JSON.stringify(result.before)).not.toContain('super-secret-token-value')
    ToolResultSchema.parse(result)
  })

  it('failure path: a non-http URL is unsupported', async () => {
    let calls = 0
    const result = await requestHttp(
      { method: 'GET', url: 'file:///etc/passwd', timeout_ms: 1000 },
      ctx('http-file'),
      {
        async send() {
          calls += 1
          return { status: 200, headers: {}, body: '' }
        },
      },
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'only http and https URLs are supported' })
    expect(JSON.stringify(result)).not.toContain('passwd')
    expect(calls).toBe(0)
  })

  it('an argument does not lower the http tier', async () => {
    let calls = 0
    const result = await requestHttp(
      { method: 'GET', url: 'http://127.0.0.1:9/health', timeout_ms: 1000 },
      ctx(undefined),
      {
        async send() {
          calls += 1
          return { status: 200, headers: {}, body: '' }
        },
      },
    )
    expect(httpRequestCapability.tier).toBe(2)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'a mutation requires an idempotency key on the call',
    })
    expect(calls).toBe(0)
    const preview = await requestHttp(
      { method: 'DELETE', url: 'http://127.0.0.1:9/health', headers: { Authorization: SECRET }, timeout_ms: 1000 },
      ctx('http-dry', true),
      {
        async send() {
          calls += 1
          return { status: 200, headers: {}, body: '' }
        },
      },
    )
    expect(preview.dry_run).toBe(true)
    expect(JSON.stringify(preview)).not.toContain('super-secret-token-value')
    expect(calls).toBe(0)
  })
})
