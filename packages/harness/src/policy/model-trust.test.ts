import { describe, expect, it } from 'vitest'
import { createModelGateway, loadGatewayConfig } from '../gateway/index.js'
import { isTrustedModel } from './index.js'

const aliases = { fast: 'gpt-5.6-luna', reason: 'gpt-5.6-luna', computer: 'c', voice: 'v', embed: 'text-embedding-3-small', transcribe: 't' }

describe('ADR-0014 model trust', () => {
  it('trusts the known families and nothing that only looks like them', () => {
    for (const model of ['gpt-5.6-luna', 'gpt-5', 'gpt-5-mini', 'gpt-4.1-mini', 'gpt-4o', 'o3', 'o4-mini']) expect(isTrustedModel(model), model).toBe(true)
    for (const model of ['llama3.1:8b', 'gpt-50', 'gpt-4', 'my-gpt-5', 'qwen2.5', 'o35']) expect(isTrustedModel(model), model).toBe(false)
  })

  it('an exact name in trustedModels is trusted; the gateway answers per alias', () => {
    expect(isTrustedModel('llama3.1:8b', ['llama3.1:8b'])).toBe(true)
    const config = loadGatewayConfig({ aliases: { ...aliases, fast: 'llama3.1:8b' }, budget: { maxTotalTokens: 1 } })
    expect(config.trustedModels).toEqual([])
    const gateway = createModelGateway({ config, transport: { complete: async () => { throw new Error('unused') } } as never })
    expect(gateway.trusted?.('fast')).toBe(false)
    expect(gateway.trusted?.('reason')).toBe(true)
    const extended = createModelGateway({ config: { ...config, trustedModels: ['llama3.1:8b'] }, transport: {} as never })
    expect(extended.trusted?.('fast')).toBe(true)
  })
})
