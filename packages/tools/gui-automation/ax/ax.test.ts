import { describe, expect, it } from 'vitest'
import { ToolResultSchema } from '@omnis/capability-spec'
import type { GuiHelper } from '../helper.js'
import { axCapabilities } from './capabilities.js'
import { createAxTools } from './tools.js'

type Reply = Record<string, unknown>
function ok(after: unknown, extra: Reply = {}): Reply {
  return { ok: true, dry_run: false, before: null, after, undo_handle: null, undo_unavailable_reason: 'fake', ...extra }
}
function fail(code: string, explanation: string): Reply {
  return {
    ok: false, dry_run: false, before: null, after: null, undo_handle: null,
    undo_unavailable_reason: 'fake', error: { code, explanation },
  }
}
function fakeHelper(script: (method: string, params: Record<string, string>) => Reply) {
  const calls: Array<{ method: string; params: Record<string, string>; dry_run?: boolean }> = []
  const helper: GuiHelper = {
    async call(request) {
      calls.push({ method: request.method, params: request.params ?? {}, dry_run: request.dry_run })
      return script(request.method, request.params ?? {})
    },
  }
  return { helper, calls }
}
const ctx = (dryRun = false, key?: string) => ({ dryRun, idempotencyKey: key, signal: undefined })
const tool = (tools: ReturnType<typeof createAxTools>, id: string) => {
  const found = tools.find((t) => t.capability.id === id)
  if (!found) throw new Error(id)
  return found
}

describe('T-230 AX rung (T4)', () => {
  it('capabilities satisfy the contract: T4 only, mutations have dry_run and an idempotency key', () => {
    for (const capability of axCapabilities) {
      expect(capability.rungs).toEqual(['T4'])
      if (capability.tier >= 1) {
        expect(capability.dry_run).toBe(true)
        expect(capability.idempotency_key).toBeTruthy()
      }
    }
  })

  it('finds an element by role and title', async () => {
    const fake = fakeHelper(() => ok({ matches: [{ ref: '42:0.1', role: 'AXButton', title: 'Save' }], count: 1 }))
    const result = await tool(createAxTools({ helper: fake.helper }), 'gui.ax.find').run(
      { app: 'com.example.app', role: 'AXButton', title: 'Save' },
      ctx(),
    )
    expect(ToolResultSchema.safeParse(result).success).toBe(true)
    expect(fake.calls[0]).toMatchObject({ method: 'gui.ax.find', params: { app: 'com.example.app', role: 'AXButton', title: 'Save' } })
  })

  it('press passes dry_run to the helper and presses once per idempotency key', async () => {
    const fake = fakeHelper(() => ok({ pressed: true }))
    const press = tool(createAxTools({ helper: fake.helper }), 'gui.ax.press')
    await press.run({ ref: '42:0.1' }, ctx(true))
    expect(fake.calls[0]?.dry_run).toBe(true)
    await press.run({ ref: '42:0.1' }, ctx(false, 'k1'))
    await press.run({ ref: '42:0.1' }, ctx(false, 'k1'))
    expect(fake.calls.filter((c) => !c.dry_run)).toHaveLength(1)
  })

  it('set_value reads back and reports E_PARTIAL when the app keeps another value', async () => {
    const fake = fakeHelper((method) => (method === 'gui.ax.read_value' ? ok({ value: 'old' }) : ok({ length: 3 })))
    const result = await tool(createAxTools({ helper: fake.helper }), 'gui.ax.set_value').run(
      { ref: '42:0.2', value: 'new' },
      ctx(),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(JSON.stringify(result)).not.toContain('"new"')
  })

  it('set_value succeeds when the read-back matches', async () => {
    const fake = fakeHelper((method) => (method === 'gui.ax.read_value' ? ok({ value: 'new' }) : ok({ length: 3 })))
    const result = await tool(createAxTools({ helper: fake.helper }), 'gui.ax.set_value').run(
      { ref: '42:0.2', value: 'new' },
      ctx(),
    )
    expect(result.ok).toBe(true)
    expect(fake.calls.map((c) => c.method)).toEqual(['gui.ax.set_value', 'gui.ax.read_value'])
  })

  it('failure path: permission denied is passed through as E_DENIED', async () => {
    const fake = fakeHelper(() => fail('E_DENIED', 'Accessibility permission is not granted'))
    const result = await tool(createAxTools({ helper: fake.helper }), 'gui.ax.read_value').run({ ref: '42:0.2' }, ctx())
    expect(result.error?.code).toBe('E_DENIED')
  })

  it('failure path: bad arguments and a malformed helper reply are E_UNSUPPORTED', async () => {
    const bad = fakeHelper(() => ({ nonsense: true }))
    const tools = createAxTools({ helper: bad.helper })
    expect((await tool(tools, 'gui.ax.press').run({ ref: '../etc' }, ctx())).error?.code).toBe('E_UNSUPPORTED')
    expect(bad.calls).toHaveLength(0)
    expect((await tool(tools, 'gui.ax.read_value').run({ ref: '42:0' }, ctx())).error?.code).toBe('E_UNSUPPORTED')
  })
})
