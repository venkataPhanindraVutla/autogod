import { CapabilitySchema, ToolResultSchema, type Capability, type Grant, type ToolResult } from '@omnis/capability-spec'
import { describe, expect, it } from 'vitest'
import { buildGrant, type ToolCall } from '../executor/index.js'
import { createLauncherInvoker, type Availability } from './availability.js'
import type { Launcher } from './launcher.js'

const capability: Capability = CapabilitySchema.parse({
  id: 'dev.shell.run',
  tier: 2,
  rungs: ['T0'],
  dry_run: true,
  idempotency_key: 'dev.shell.run',
  tier_escalation: [],
})

function launcherOf(sent: Array<{ id: string; args: unknown; options: unknown }>): Launcher & Availability {
  return {
    unavailableReason: () => undefined,
    isAvailable: () => true,
    serverOf: () => 'dev-infra',
    contracts: () => [
      { capability, inputSchema: { type: 'object', properties: { command: {}, policy: {}, roots: {} } } },
      { capability: { ...capability, id: 'dev.git.status' }, inputSchema: { type: 'object' } },
    ],
    async callTool(id: string, args: unknown, options: unknown): Promise<ToolResult> {
      sent.push({ id, args, options })
      return ToolResultSchema.parse({ ok: true, dry_run: false, before: null, after: null, undo_handle: 'u' })
    },
  } as unknown as Launcher & Availability
}

const grant: Grant = buildGrant({ tier: 2, triggers: [], method: 'notify', roots: ['/work'], orgDomains: [], taskId: 't', nodeId: 'n' })

function callOf(over: Partial<ToolCall> = {}): ToolCall {
  return { nodeId: 'n', capabilityId: 'dev.shell.run', rung: 'T0', args: { command: 'ls' }, dryRun: false, idempotencyKey: 'k', grant, signal: new AbortController().signal, ...over }
}

describe('T-024 the launcher invoker carries the grant (ADR-0011)', () => {
  it('hands the grant and the per-call key to the tool server call', async () => {
    const sent: Array<{ id: string; args: unknown; options: unknown }> = []
    await createLauncherInvoker(launcherOf(sent)).invoke(callOf())
    expect(sent).toEqual([{ id: 'dev.shell.run', args: { command: 'ls' }, options: { dryRun: false, idempotencyKey: 'k', grant } }])
  })

  it('also hands it to an inner invoker unchanged', async () => {
    const seen: ToolCall[] = []
    const inner = {
      async invoke(call: ToolCall) {
        seen.push(call)
        return ToolResultSchema.parse({ ok: true, dry_run: false, before: null, after: null, undo_handle: 'u' })
      },
    }
    await createLauncherInvoker(launcherOf([]), inner).invoke(callOf())
    expect(seen[0]?.grant).toEqual(grant)
  })

  it('reports the argument names a tool declares, so the legacy bridge writes only those', () => {
    const invoker = createLauncherInvoker(launcherOf([]))
    expect([...(invoker.argKeys?.('dev.shell.run') ?? [])].sort()).toEqual(['command', 'policy', 'roots'])
    expect([...(invoker.argKeys?.('dev.git.status') ?? [])]).toEqual([])
    expect(invoker.argKeys?.('unknown.tool.id')).toBeUndefined()
  })
})
