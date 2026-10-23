import { describe, expect, it } from 'vitest'
import { grantRootedArgs, grantSuppliedArgs, withGrantRoots } from './grant-roots.js'
import type { ArgsSchema } from './types.js'

/** A strict internal schema that needs roots, like the docs and files tools. */
const inner: ArgsSchema = {
  parse(input: unknown) {
    const record = input as Record<string, unknown>
    if (typeof record.path !== 'string' || !Array.isArray(record.roots) || record.roots.length === 0) throw new Error('bad args')
    for (const key of Object.keys(record)) if (!['path', 'roots', 'bin'].includes(key)) throw new Error(`unknown ${key}`)
    return { path: record.path, roots: record.roots, bin: record.bin ?? 'tool' }
  },
  toJSONSchema() {
    return { type: 'object', properties: { path: { type: 'string' }, roots: { type: 'array' }, bin: { type: 'string' } }, required: ['path', 'roots'] }
  },
}

describe('T-025 grant-supplied arguments', () => {
  it('publishes no supplied key, refuses any reserved key, and still checks the rest', () => {
    const published = grantRootedArgs(inner)
    expect(published.toJSONSchema()).toEqual({ type: 'object', properties: { path: { type: 'string' }, bin: { type: 'string' } }, required: ['path'] })
    expect(published.parse({ path: '/a' })).toEqual({ path: '/a', bin: 'tool' })
    for (const key of ['roots', 'policy', 'bin', 'grant', 'confirmed', 'org_domains']) expect(() => published.parse({ path: '/a', [key]: 1 }), key).toThrow()
    expect(() => published.parse({})).toThrow()
    const both = grantSuppliedArgs(inner, ['roots', 'bin'], { roots: ['/'] })
    expect(both.parse({ path: '/a' })).toEqual({ path: '/a' })
    expect(both.toJSONSchema()).toEqual({ type: 'object', properties: { path: { type: 'string' } }, required: ['path'] })
  })

  it('the tool gets the grant roots, and none without a grant', () => {
    const grant = { tier: 1 as const, triggers: [], method: 'auto' as const, roots: ['/granted'], org_domains: [], task_id: 't', node_id: 'n' }
    expect(withGrantRoots({ path: '/a' }, grant)).toEqual({ path: '/a', roots: ['/granted'] })
    expect(withGrantRoots({ path: '/a', roots: ['/'] }, undefined)).toEqual({ path: '/a', roots: [] })
  })
})
