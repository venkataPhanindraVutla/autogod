import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { attachToolServer, CAPABILITY_META_KEY } from './server.js'
import { grantedRootsFromEnv } from './stdio.js'
import { exampleEcho } from './example-stub.js'

describe('kit capability metadata and stdio helpers', () => {
  it('tools/list carries the full capability contract in _meta', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    attachToolServer({ tools: [exampleEcho], input, output })
    const lines: string[] = []
    output.setEncoding('utf8')
    output.on('data', (chunk: string) => lines.push(...chunk.split('\n').filter(Boolean)))
    input.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n')
    input.write('{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n')
    await new Promise((resolve) => setTimeout(resolve, 50))
    const listed = JSON.parse(lines[1] ?? '{}') as { result: { tools: Array<{ name: string; _meta: Record<string, unknown> }> } }
    const [tool] = listed.result.tools
    expect(tool?._meta[CAPABILITY_META_KEY]).toEqual({
      id: exampleEcho.id,
      tier: exampleEcho.tier,
      rungs: [...exampleEcho.rungs],
      dry_run: exampleEcho.dry_run,
      idempotency_key: exampleEcho.idempotency_key,
      tier_escalation: [],
    })
  })

  it('grantedRootsFromEnv returns absolute roots and fails closed on bad input', () => {
    expect(grantedRootsFromEnv({ OMNIS_GRANTED_ROOTS: '["/a","/b"]' })).toEqual(['/a', '/b'])
    expect(grantedRootsFromEnv({})).toEqual([])
    expect(grantedRootsFromEnv({ OMNIS_GRANTED_ROOTS: 'nope' })).toEqual([])
    expect(grantedRootsFromEnv({ OMNIS_GRANTED_ROOTS: '["relative"]' })).toEqual([])
  })
})
