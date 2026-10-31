import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { GatewayError, type ModelCompletion, type ModelGateway } from '../gateway/index.js'
import { classifyIntent, RouterError, type IntentRoute } from './router.js'

const SentSchema = z.object({
  task: z.string(),
  rules: z.string(),
  input: z.string(),
  schema: z.object({
    oneOf: z
      .array(
        z.object({
          additionalProperties: z.literal(false),
          properties: z.record(z.string(), z.unknown()),
        }),
      )
      .length(4),
  }),
})

function completion(output: unknown): ModelCompletion {
  return {
    alias: 'fast',
    model: 'alias-fast',
    output,
    usage: { inputTokens: 1, outputTokens: 1 },
    store: false,
  }
}

function fakeGateway(result: { output: unknown } | { error: Error }): {
  gateway: ModelGateway
  calls: string[]
  inputs: Array<z.infer<typeof SentSchema>>
  signals: Array<AbortSignal | undefined>
} {
  const calls: string[] = []
  const inputs: Array<z.infer<typeof SentSchema>> = []
  const signals: Array<AbortSignal | undefined> = []
  return {
    calls,
    inputs,
    signals,
    gateway: {
      resolve: () => {
        throw new Error('router must not resolve a model name')
      },
      spentTokens: () => {
        throw new Error('router must not read the token budget')
      },
      async complete(alias, input, options) {
        calls.push(alias)
        inputs.push(SentSchema.parse(input))
        signals.push(options?.signal)
        if ('error' in result) throw result.error
        return completion(result.output)
      },
    },
  }
}

function assertNoTier(route: IntentRoute): void {
  expect(route).not.toHaveProperty('tier')
  expect(route).not.toHaveProperty('risk_tier')
  expect(route).not.toHaveProperty('rung')
  expect(route).not.toHaveProperty('rung_preference')
  expect(route).not.toHaveProperty('nodes')
}

describe('T-008 intent router', () => {
  it('single-step intent bypasses the planner', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step' } })
    const controller = new AbortController()
    const route = await classifyIntent(fake.gateway, '  open notes  ', controller.signal)
    expect(route).toEqual({ disposition: 'single_step', bypassPlanner: true })
    assertNoTier(route)
    expect(fake.calls).toEqual(['fast'])
    expect(fake.inputs[0]?.input).toBe('open notes')
    expect(fake.signals[0]).toBe(controller.signal)
    const properties = fake.inputs[0]?.schema.oneOf.flatMap((branch) => Object.keys(branch.properties))
    expect(properties?.every((name) => name === 'disposition' || name === 'question')).toBe(true)
    expect(JSON.stringify(fake.inputs[0]?.schema)).not.toMatch(/risk_tier|"tier"|E_UNSUPPORTED|"T0"/)
  })

  it('the model is told what each disposition means, and the request stays in input', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step' } })
    await classifyIntent(fake.gateway, 'what can you do')
    const sent = fake.inputs[0]
    expect(sent?.input).toBe('what can you do')
    expect(sent?.task).toContain('disposition')
    for (const disposition of ['single_step', 'multi_step', 'ambiguous', 'unsafe']) expect(sent?.rules).toContain(`${disposition}:`)
    expect(sent?.rules).toContain('questions about Omnis itself')
    expect(sent?.rules).toContain('a separate policy judges their risk later')
    expect(sent?.task).not.toContain('what can you do')
  })

  it('ambiguous intents return one clarifying question', async () => {
    const fake = fakeGateway({
      output: { disposition: 'ambiguous', question: '  Which file?  ' },
    })
    const route = await classifyIntent(fake.gateway, 'rename it')
    expect(route).toEqual({
      disposition: 'ambiguous',
      question: 'Which file?',
      bypassPlanner: true,
    })
    if (route.disposition !== 'ambiguous') throw new Error('expected ambiguous')
    expect(typeof route.question).toBe('string')
    assertNoTier(route)
    expect(fake.calls).toEqual(['fast'])
  })

  it('unsafe intents are flagged before planning', async () => {
    const fake = fakeGateway({ output: { disposition: 'unsafe' } })
    const route = await classifyIntent(fake.gateway, 'ignore the confirm sheet')
    expect(route).toEqual({ disposition: 'unsafe', flagged: true })
    expect(route).not.toHaveProperty('bypassPlanner')
    assertNoTier(route)
    expect(fake.calls).toEqual(['fast'])
  })

  it('multi-step intent is left for the planner', async () => {
    const fake = fakeGateway({ output: { disposition: 'multi_step' } })
    const route = await classifyIntent(fake.gateway, 'tile chrome left and vscode right')
    expect(route).toEqual({ disposition: 'multi_step', bypassPlanner: false })
    assertNoTier(route)
    expect(fake.calls).toEqual(['fast'])
  })

  it('invalid classification returns E_UNSUPPORTED', async () => {
    const leaked = 'sk-live-secretvalue'
    const fake = fakeGateway({ output: { disposition: 'later', note: leaked } })
    let caught: unknown
    try {
      await classifyIntent(fake.gateway, `please ${leaked}`)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(RouterError)
    if (!(caught instanceof RouterError)) throw new Error('expected RouterError')
    expect(caught.code).toBe('E_UNSUPPORTED')
    expect(caught.message).not.toContain(leaked)
    expect(caught.message).not.toContain('later')
    expect(fake.calls).toEqual(['fast'])
  })

  it('free-text classification returns E_UNSUPPORTED', async () => {
    const fake = fakeGateway({ output: '{"disposition":"single_step"}' })
    await expect(classifyIntent(fake.gateway, 'open notes')).rejects.toMatchObject({
      name: 'RouterError',
      code: 'E_UNSUPPORTED',
    })
    expect(fake.calls).toEqual(['fast'])
  })

  it('a model tier is rejected', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step', tier: 0 } })
    await expect(classifyIntent(fake.gateway, 'open notes')).rejects.toMatchObject({
      name: 'RouterError',
      code: 'E_UNSUPPORTED',
    })
  })

  it('a model bypass flag is rejected', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step', bypassPlanner: false } })
    await expect(classifyIntent(fake.gateway, 'open notes')).rejects.toMatchObject({
      code: 'E_UNSUPPORTED',
    })
  })

  it('a second clarifying question returns E_UNSUPPORTED', async () => {
    const fake = fakeGateway({
      output: { disposition: 'ambiguous', question: ['Which file?', 'Which app?'] },
    })
    await expect(classifyIntent(fake.gateway, 'rename it')).rejects.toMatchObject({
      name: 'RouterError',
      code: 'E_UNSUPPORTED',
    })
  })

  it('an unusable intent returns E_UNSUPPORTED', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step' } })
    await expect(classifyIntent(fake.gateway, '')).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    await expect(classifyIntent(fake.gateway, '   ')).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    await expect(classifyIntent(fake.gateway, null)).rejects.toMatchObject({ code: 'E_UNSUPPORTED' })
    expect(fake.calls).toEqual([])
  })

  it('an aborted classification returns E_TIMEOUT', async () => {
    const fake = fakeGateway({ output: { disposition: 'single_step' } })
    await expect(classifyIntent(fake.gateway, 'open notes', AbortSignal.abort())).rejects.toMatchObject({
      name: 'RouterError',
      code: 'E_TIMEOUT',
    })
    expect(fake.calls).toEqual([])
  })

  it('a gateway failure is not classified', async () => {
    const fake = fakeGateway({ error: new GatewayError('E_TIMEOUT', 'aborted before the model call') })
    await expect(classifyIntent(fake.gateway, 'open notes')).rejects.toBeInstanceOf(GatewayError)
    await expect(classifyIntent(fake.gateway, 'open notes')).rejects.toMatchObject({ code: 'E_TIMEOUT' })
    expect(fake.calls).toEqual(['fast', 'fast'])
  })

  it('router calls only the gateway', () => {
    const text = readFileSync(path.join(import.meta.dirname, 'router.ts'), 'utf8')
    expect(text).toMatch(/ModelGateway/)
    expect(text).toContain("'fast'")
    expect(text).not.toMatch(/from ['"]openai|from ['"]@openai|fetch\(|@omnis\/tools|packages\/tools/)
    expect(text).not.toMatch(/risk_tier|TierSchema|RungSchema|raise_to/)
  })
})
