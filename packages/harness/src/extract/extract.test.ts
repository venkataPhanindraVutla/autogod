import { describe, expect, it } from 'vitest'
import type { ModelGateway } from '../gateway/index.js'
import { csvCell, extractStructured, toCsv } from './index.js'

const schema = {
  type: 'object',
  properties: { vendor: { type: 'string' }, total: { type: 'number' } },
  required: ['vendor', 'total'],
}

function fakeGateway(outputs: unknown[]) {
  const calls: Array<{ alias: string; input: Record<string, unknown> }> = []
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
      calls.push({ alias, input: input as Record<string, unknown> })
      const output = outputs[Math.min(calls.length - 1, outputs.length - 1)]
      return { alias: 'fast', model: 'fake', output, usage: { inputTokens: 1, outputTokens: 1 }, store: false }
    },
  }
  return { gateway, calls }
}

describe('T-202 structured extraction', () => {
  it('validates the model output and tags it untrusted; only the fast alias is used', async () => {
    const { gateway, calls } = fakeGateway([{ vendor: 'ACME', total: 12.5 }])
    const out = await extractStructured({ gateway, markdown: '# Receipt', schema })
    expect(out).toMatchObject({ ok: true, data: { vendor: 'ACME', total: 12.5 }, attempts: 1, untrusted: { source: 'web_page' } })
    expect(calls.map((c) => c.alias)).toEqual(['fast'])
    expect(calls[0]?.input.markdown).toBe('# Receipt')
    expect(calls[0]?.input.json_schema).toEqual(schema)
  })

  it('retries once with the validation errors, then succeeds', async () => {
    const { gateway, calls } = fakeGateway([{ vendor: 'ACME', total: 'twelve' }, { vendor: 'ACME', total: 12 }])
    const out = await extractStructured({ gateway, markdown: 'x', schema })
    expect(out).toMatchObject({ ok: true, attempts: 2 })
    expect(calls[1]?.input.validation_errors).toEqual([expect.objectContaining({ path: 'total' })])
  })

  it('returns E_PARTIAL with the invalid fields after one failed retry', async () => {
    const { gateway, calls } = fakeGateway([{ vendor: 'ACME', total: 'a' }, { vendor: 'ACME', total: 'b' }])
    const out = await extractStructured({ gateway, markdown: 'x', schema })
    expect(calls).toHaveLength(2)
    expect(out).toMatchObject({
      ok: false,
      code: 'E_PARTIAL',
      attempts: 2,
      partial: { vendor: 'ACME', total: 'b' },
      untrusted: { source: 'web_page' },
    })
    expect(out.ok === false && out.invalid_fields.map((f) => f.path)).toEqual(['total'])
  })

  it('an unsupported schema fails before any model call', async () => {
    const { gateway, calls } = fakeGateway([{}])
    const out = await extractStructured({ gateway, markdown: 'x', schema: { type: 'not-a-type' } })
    expect(out).toMatchObject({ ok: false, code: 'E_UNSUPPORTED' })
    expect(calls).toHaveLength(0)
  })
})

describe('T-202 CSV writer', () => {
  it('prefixes formula-looking cells, keeps numbers numeric, and quotes', () => {
    for (const cell of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\t=x']) expect(csvCell(cell)).toBe(`'${cell}`)
    expect(csvCell(-5)).toBe('-5')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(toCsv([{ name: '=HYPERLINK("http://evil.test")', n: 1 }, { name: 'ok', n: -2 }])).toBe(
      'name,n\r\n"\'=HYPERLINK(""http://evil.test"")",1\r\nok,-2\r\n',
    )
  })
})
