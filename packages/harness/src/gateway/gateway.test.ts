import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadGatewayConfig, type GatewayConfig } from './config.js'
import { BudgetExceededError, GatewayError, TransportError } from './errors.js'
import { createModelGateway } from './gateway.js'
import { createResponsesTransport, type ModelRequest, type ModelResponse } from './transport.js'

function config(maxTotalTokens: number, maxAttempts = 3): GatewayConfig {
  return loadGatewayConfig({
    aliases: {
      fast: 'alias-fast',
      reason: 'alias-reason',
      computer: 'alias-computer',
      voice: 'alias-voice',
      embed: 'alias-embed',
      transcribe: 'alias-transcribe',
    },
    budget: { maxTotalTokens },
    retry: { maxAttempts, backoffMs: 0 },
  })
}

function scripted(responses: Array<ModelResponse | Error>) {
  const seen: ModelRequest[] = []
  let index = 0
  return {
    seen,
    transport: {
      async complete(request: ModelRequest): Promise<ModelResponse> {
        seen.push(request)
        const next = responses[index]
        index += 1
        if (!next) throw new TransportError('scripted transport ran out of responses', false)
        if (next instanceof Error) throw next
        return next
      },
    },
  }
}

describe('T-004 ModelGateway', () => {
  it('Aliases resolved from config', async () => {
    const fake = scripted([
      { output: { text: 'ok' }, usage: { inputTokens: 2, outputTokens: 3 } },
    ])
    const gateway = createModelGateway({ config: config(100), transport: fake.transport })
    expect(gateway.resolve('reason')).toBe('alias-reason')
    expect(gateway.resolve('transcribe')).toBe('alias-transcribe')
    const completion = await gateway.complete('fast', { prompt: 'hello' })
    expect(completion.model).toBe('alias-fast')
    expect(completion.alias).toBe('fast')
    expect(completion.store).toBe(false)
    expect(fake.seen[0]?.model).toBe('alias-fast')
    expect(fake.seen[0]?.store).toBe(false)
    expect(completion.output).toEqual({ text: 'ok' })
  })

  it('budget overrun raises a typed error', async () => {
    const fake = scripted([
      { output: { text: 'first' }, usage: { inputTokens: 4, outputTokens: 2 } },
      { output: { text: 'second' }, usage: { inputTokens: 4, outputTokens: 2 } },
    ])
    const gateway = createModelGateway({ config: config(10), transport: fake.transport })
    await gateway.complete('fast', { prompt: 'one' })
    await expect(gateway.complete('fast', { prompt: 'two' })).rejects.toBeInstanceOf(BudgetExceededError)
    expect(gateway.spentTokens()).toBe(12)
    await expect(gateway.complete('fast', { prompt: 'three' })).rejects.toBeInstanceOf(BudgetExceededError)
    expect(fake.seen).toHaveLength(2)
  })

  it('redaction test passes', async () => {
    const spans: unknown[] = []
    const lines: string[] = []
    const fake = scripted([
      {
        output: { text: 'done', leaked: 'sk-live-secretvalue' },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ])
    const gateway = createModelGateway({
      config: config(50),
      transport: fake.transport,
      tracer: { record: (span) => spans.push(span) },
      log: { write: (line) => lines.push(line) },
    })
    const completion = await gateway.complete('voice', {
      prompt: 'use sk-promptsecretvalue',
      shot: 'data:image/png;base64,AAAA',
      password: 'hunter2',
      ref: '{{cred:github}}',
    })
    const blob = JSON.stringify(spans) + lines.join('\n')
    expect(blob).not.toContain('sk-promptsecretvalue')
    expect(blob).not.toContain('sk-live-secretvalue')
    expect(blob).not.toContain('data:image/png;base64,AAAA')
    expect(blob).not.toContain('hunter2')
    expect(blob).toContain('{{cred:github}}')
    expect(blob).toContain('[redacted]')
    expect(JSON.stringify(completion.output)).toContain('sk-live-secretvalue')
  })

  it('unknown alias returns E_UNSUPPORTED and does not call the transport', async () => {
    const fake = scripted([])
    const gateway = createModelGateway({ config: config(10), transport: fake.transport })
    await expect(gateway.complete('gpt-4o', { prompt: 'no' })).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
    })
    expect(fake.seen).toHaveLength(0)
  })

  it('retries a retriable transport error and does not retry a hard failure', async () => {
    const flaky = scripted([
      new TransportError('status 503', true),
      new TransportError('status 503', true),
      { output: { text: 'recovered' }, usage: { inputTokens: 1, outputTokens: 1 } },
    ])
    const gateway = createModelGateway({ config: config(20), transport: flaky.transport })
    const completion = await gateway.complete('embed', { prompt: 'x' })
    expect(completion.output).toEqual({ text: 'recovered' })
    expect(flaky.seen).toHaveLength(3)

    const hard = scripted([new TransportError('status 400', false)])
    const other = createModelGateway({ config: config(20, 5), transport: hard.transport })
    await expect(other.complete('embed', { prompt: 'y' })).rejects.toBeInstanceOf(TransportError)
    expect(hard.seen).toHaveLength(1)
  })

  it('Responses transport sends store false and hides the provider key', async () => {
    let seenBody = ''
    let seenAuth = ''
    const transport = createResponsesTransport({
      endpoint: 'http://127.0.0.1:9/v1/responses',
      apiKey: 'sk-transportsecretvalue',
      fetchImpl: async (_url, init) => {
        seenBody = String(init?.body ?? '')
        seenAuth = String(new Headers(init?.headers).get('authorization'))
        return new Response(JSON.stringify({ output: [{ type: 'message' }], usage: { input_tokens: 1, output_tokens: 2 } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const response = await transport.complete({
      alias: 'fast',
      model: 'alias-fast',
      input: { prompt: 'hi' },
      store: false,
    })
    expect(JSON.parse(seenBody)).toMatchObject({ model: 'alias-fast', store: false })
    expect(seenAuth).toBe('Bearer sk-transportsecretvalue')
    expect(response.usage).toEqual({ inputTokens: 1, outputTokens: 2 })

    const broken = createResponsesTransport({
      endpoint: 'http://127.0.0.1:9/v1/responses',
      apiKey: 'sk-transportsecretvalue',
      fetchImpl: async () => new Response('not-json', { status: 200 }),
    })
    await expect(
      broken.complete({ alias: 'fast', model: 'alias-fast', input: {}, store: false }),
    ).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
  })

  it('gateway sources do not hard-code a provider model name', () => {
    const dir = import.meta.dirname
    const sources = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    const banned = /gpt-|text-embedding|whisper-|tts-1|computer-use-preview|o1-|o3-/
    for (const name of sources) {
      const text = readFileSync(path.join(dir, name), 'utf8')
      expect(text, name).not.toMatch(banned)
    }
  })

  it('an aborted signal is not retried', async () => {
    const fake = scripted([{ output: { text: 'nope' }, usage: { inputTokens: 1, outputTokens: 1 } }])
    const gateway = createModelGateway({ config: config(20, 4), transport: fake.transport })
    const signal = AbortSignal.abort()
    await expect(gateway.complete('fast', { prompt: 'stop' }, { signal })).rejects.toBeInstanceOf(GatewayError)
    expect(fake.seen).toHaveLength(0)
  })
})

describe('T-301 realtime client secret minting', () => {
  it('refuses with E_UNSUPPORTED when the transport cannot mint', async () => {
    const gateway = createModelGateway({
      config: loadGatewayConfig({ aliases: { fast: 'a', reason: 'b', computer: 'c', voice: 'd', embed: 'e', transcribe: 'f' }, budget: { maxTotalTokens: 10 } }),
      transport: { complete: async () => ({ output: null, usage: { inputTokens: 0, outputTokens: 0 } }) },
    })
    await expect(gateway.mintRealtimeSecret({ type: 'realtime' })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
  })
})

describe('T-309 record_content', () => {
  function capture(output: unknown) {
    const spans: unknown[] = []
    const lines: string[] = []
    const fake = scripted([{ output, usage: { inputTokens: 3, outputTokens: 4 } }])
    const gateway = createModelGateway({
      config: config(100),
      transport: fake.transport,
      tracer: { record: (span) => spans.push(span) },
      log: { write: (line) => lines.push(line) },
    })
    return { gateway, spans, lines }
  }

  it('record_content false keeps metadata and drops content', async () => {
    const { gateway, spans, lines } = capture({ text: 'REPLY-MARKER' })
    const out = await gateway.complete('fast', { say: 'INPUT-MARKER', tool: { arguments: { a: 'ARG-MARKER' } } }, { record_content: false })
    expect(out.output).toEqual({ text: 'REPLY-MARKER' })
    const all = JSON.stringify([spans, lines])
    for (const marker of ['INPUT-MARKER', 'REPLY-MARKER', 'ARG-MARKER']) expect(all).not.toContain(marker)
    expect(spans[0]).toMatchObject({ alias: 'fast', model: 'alias-fast', usage: { inputTokens: 3, outputTokens: 4 }, status: 'ok', content: false })
    expect((spans[0] as { inputLength: number }).inputLength).toBeGreaterThan(0)
    expect((spans[0] as { outputLength: number }).outputLength).toBeGreaterThan(0)
    expect(typeof (spans[0] as { latencyMs: number }).latencyMs).toBe('number')
  })

  it('a failed call logs the error code and no content', async () => {
    const lines: string[] = []
    const fake = scripted([new TransportError('boom INPUT-MARKER', false)])
    const gateway = createModelGateway({ config: config(100), transport: fake.transport, log: { write: (l) => lines.push(l) } })
    await expect(gateway.complete('fast', { say: 'INPUT-MARKER' }, { record_content: false })).rejects.toBeInstanceOf(TransportError)
    expect(lines.join('')).not.toContain('INPUT-MARKER')
    expect(JSON.parse(lines[0]!)).toMatchObject({ status: 'error', error_code: 'E_TRANSPORT' })
  })

  it('a default call still records content', async () => {
    const { gateway, spans, lines } = capture({ text: 'REPLY-MARKER' })
    await gateway.complete('fast', { say: 'INPUT-MARKER' })
    expect(spans[0]).toMatchObject({ input: { say: 'INPUT-MARKER' }, output: { text: 'REPLY-MARKER' } })
    expect(lines.join('')).toContain('INPUT-MARKER')
  })
})
