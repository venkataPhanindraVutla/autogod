import { describe, expect, it } from 'vitest'
import { loadGatewayConfig } from './config.js'
import { createModelGateway, type TraceSpan } from './gateway.js'
import { createResponsesTransport } from './transport.js'

const KEY = 'sk-embedsecretvalue'

function setup(options: { maxTotalTokens?: number; statuses?: number[]; embeddingsUrl?: string } = {}) {
  const calls: Array<{ url: string; body: { model: string; input: string[] }; auth: string }> = []
  const spans: TraceSpan[] = []
  const lines: string[] = []
  const statuses = [...(options.statuses ?? [])]
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body))
    calls.push({ url: String(url), body, auth: String(new Headers(init?.headers).get('authorization')) })
    const status = statuses.shift() ?? 200
    if (status !== 200) return new Response(`secret-body ${KEY}`, { status })
    // Out of order on purpose: the transport must sort by index.
    const data = (body.input as string[]).map((text, index) => ({ index, embedding: [text.length, index] })).reverse()
    return new Response(JSON.stringify({ data, usage: { prompt_tokens: 10, total_tokens: 10 } }), { status: 200 })
  }
  const gateway = createModelGateway({
    config: loadGatewayConfig({
      aliases: { fast: 'f', reason: 'r', computer: 'c', voice: 'v', embed: 'alias-embed', transcribe: 't' },
      budget: { maxTotalTokens: options.maxTotalTokens ?? 1000 },
      retry: { maxAttempts: 3, backoffMs: 0 },
      ...(options.embeddingsUrl ? { embeddings: { url: options.embeddingsUrl } } : {}),
    }),
    transport: createResponsesTransport({ endpoint: 'http://127.0.0.1:9/v1/responses', apiKey: KEY, fetchImpl }),
    tracer: { record: (span) => spans.push(span) },
    log: { write: (line) => lines.push(line) },
  })
  return { gateway, calls, spans, lines }
}

describe('T-026 gateway embeddings', () => {
  it('posts {model, input} to the default embeddings url and parses data[0].embedding', async () => {
    const { gateway, calls } = setup()
    expect(await gateway.embed('hello')).toEqual([5, 0])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/embeddings')
    expect(calls[0]?.body).toEqual({ model: 'alias-embed', input: ['hello'] })
    expect(calls[0]?.auth).toBe(`Bearer ${KEY}`)
  })

  it('embeddings.url is configurable and embedMany returns vectors in input order', async () => {
    const { gateway, calls } = setup({ embeddingsUrl: 'http://127.0.0.1:9/custom' })
    expect(await gateway.embedMany(['a', 'bb', 'ccc'])).toEqual([[1, 0], [2, 1], [3, 2]])
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('http://127.0.0.1:9/custom')
  })

  it('retries 429 and 5xx, and a 4xx is not retried', async () => {
    const flaky = setup({ statuses: [429, 503] })
    expect(await flaky.gateway.embed('x')).toEqual([1, 0])
    expect(flaky.calls).toHaveLength(3)
    expect(flaky.spans[0]?.attempts).toBe(3)
    const hard = setup({ statuses: [400] })
    await expect(hard.gateway.embed('x')).rejects.toMatchObject({ retriable: false })
    expect(hard.calls).toHaveLength(1)
  })

  it('counts prompt_tokens against the budget and fails once it is passed', async () => {
    const { gateway } = setup({ maxTotalTokens: 15 })
    await gateway.embed('one')
    expect(gateway.spentTokens()).toBe(10)
    await expect(gateway.embed('two')).rejects.toMatchObject({ code: 'E_BUDGET' })
    await expect(gateway.embed('three')).rejects.toMatchObject({ code: 'E_BUDGET' })
  })

  it('never puts the key or the response body in errors, traces or logs', async () => {
    const failing = setup({ statuses: [500, 500, 500] })
    const error = await failing.gateway.embed('x').catch((caught: unknown) => caught)
    expect(String((error as Error).message)).not.toContain(KEY)
    expect(String((error as Error).message)).not.toContain('secret-body')
    const ok = setup()
    await ok.gateway.embed('x')
    expect(JSON.stringify([ok.spans, ok.lines, failing.spans, failing.lines])).not.toContain(KEY)
  })

  it('record_content false traces the input length only', async () => {
    const { gateway, spans, lines } = setup()
    await gateway.embed('private text', { record_content: false })
    expect(spans[0]).toMatchObject({ alias: 'embed', content: false, inputLength: JSON.stringify(['private text']).length })
    expect(spans[0]?.input).toBeUndefined()
    expect(lines.join('\n')).not.toContain('private text')
  })

  it('rejects a body whose vector count does not match the input', async () => {
    const transport = createResponsesTransport({
      endpoint: 'http://127.0.0.1:9/v1/responses',
      apiKey: KEY,
      fetchImpl: async () => new Response(JSON.stringify({ data: [], usage: { prompt_tokens: 1 } }), { status: 200 }),
    })
    await expect(transport.embed?.({ url: 'http://x', model: 'm', input: ['a'] })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
  })
})
