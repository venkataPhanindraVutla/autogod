import { describe, expect, it } from 'vitest'
import { TransportError } from './errors.js'
import { createResponsesTransport } from './transport.js'

const KEY = 'sk-mappingsecretvalue'
const usage = { input_tokens: 3, output_tokens: 4 }

function harness(reply: unknown, status = 200) {
  const bodies: Array<Record<string, unknown>> = []
  const transport = createResponsesTransport({
    endpoint: 'http://127.0.0.1:9/v1/responses',
    apiKey: KEY,
    fetchImpl: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
      return new Response(JSON.stringify(reply), { status, headers: { 'content-type': 'application/json' } })
    },
  })
  const send = (input: unknown) => transport.complete({ alias: 'fast', model: 'alias-fast', input, store: false })
  return { bodies, send }
}

const textReply = (...texts: string[]) => ({
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: texts.map((text) => ({ type: 'output_text', text, annotations: [] })) },
  ],
  usage,
})

describe('T-027 Responses request and reply mapping', () => {
  it('sends a string input unchanged and returns the text', async () => {
    const h = harness(textReply('hello there'))
    const response = await h.send('say hi')
    expect(h.bodies[0]).toEqual({ model: 'alias-fast', input: 'say hi', store: false })
    expect(response.output).toBe('hello there')
    expect(response.usage).toEqual({ inputTokens: 3, outputTokens: 4 })
  })

  it('maps an object input with schema, json_schema and instructions', async () => {
    const h = harness(textReply('{"ok":true}'))
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    const withSchema = await h.send({ task: 'route', input: 'hi', schema })
    expect(h.bodies[0]).toEqual({
      model: 'alias-fast',
      instructions:
        'You are a component of Omnis, a local laptop agent. The user message is a JSON payload; follow its "task" field. Reply with JSON only, matching the response schema.',
      input: [{ role: 'user', content: JSON.stringify({ task: 'route', input: 'hi' }) }],
      text: { format: { type: 'json_schema', name: 'omnis_output', schema, strict: false } },
      store: false,
    })
    expect(withSchema.output).toEqual({ ok: true })

    await h.send({ task: 'plan', json_schema: schema, instructions: 'Be brief.' })
    expect(h.bodies[1]?.instructions).toMatch(/^Be brief\.\n\nYou are a component of Omnis/)
    expect(h.bodies[1]?.input).toEqual([{ role: 'user', content: JSON.stringify({ task: 'plan' }) }])
    expect(h.bodies[1]?.text).toMatchObject({ format: { schema } })

    await h.send({ task: 'chat' })
    expect(h.bodies[2]?.text).toBeUndefined()
    expect(String(h.bodies[2]?.instructions)).not.toContain('Reply with JSON only')
  })

  it('wraps a non-object root, unwraps the reply and strips $schema', async () => {
    const h = harness(textReply('{"result":{"disposition":"single_step"}}'))
    const union = { $schema: 'http://json-schema.org/draft-07/schema#', anyOf: [{ type: 'object' }, { type: 'string' }] }
    const response = await h.send({ task: 'route', schema: union })
    expect(h.bodies[0]?.text).toEqual({
      format: {
        type: 'json_schema',
        name: 'omnis_output',
        schema: {
          type: 'object',
          properties: { result: { anyOf: [{ type: 'object' }, { type: 'string' }] } },
          required: ['result'],
          additionalProperties: false,
        },
        strict: false,
      },
    })
    expect(response.output).toEqual({ disposition: 'single_step' })

    const plain = harness(textReply('{"a":1}'))
    await plain.send({ task: 't', schema: { $schema: 'x', type: 'object' } })
    expect(plain.bodies[0]?.text).toMatchObject({ format: { schema: { type: 'object' } } })
    expect(JSON.stringify(plain.bodies[0])).not.toContain('$schema')
  })

  it('joins output_text parts across a reasoning item', async () => {
    const h = harness(textReply('{"a":', '1}'))
    const response = await h.send({ task: 't', schema: { type: 'object' } })
    expect(response.output).toEqual({ a: 1 })
  })

  it('invalid JSON is E_UNSUPPORTED and a refusal is E_DENIED, without body text', async () => {
    const bad = harness(textReply('sk-leaky not json'))
    const failure = await bad.send({ task: 't', schema: { type: 'object' } }).catch((error: unknown) => error)
    expect(failure).toMatchObject({ code: 'E_UNSUPPORTED', message: 'model reply was not valid JSON' })

    const empty = harness({ output: [], usage })
    await expect(empty.send({ task: 't', schema: { type: 'object' } })).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })

    const refused = harness({
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'secret refusal text' }] }],
      usage,
    })
    const denied = await refused.send({ task: 't', schema: { type: 'object' } }).catch((error: unknown) => error)
    expect(denied).toMatchObject({ code: 'E_DENIED', message: 'the model refused the request' })
  })

  it('the key never appears in a request body or an error', async () => {
    const h = harness(textReply('{}'))
    await h.send({ task: 't', schema: { type: 'object' } })
    expect(JSON.stringify(h.bodies)).not.toContain(KEY)

    const failing = harness({ error: { message: `bad key ${KEY}` } }, 400)
    const failure = await failing.send({ task: 't' }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(TransportError)
    expect((failure as Error).message).toBe('model transport status 400')
    expect((failure as Error).message).not.toContain(KEY)
  })
})
