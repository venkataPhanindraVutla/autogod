import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createLogger } from '@omnis/shared'
import { describe, expect, it } from 'vitest'
import { openCheckpointStore, type CheckpointStore } from '../src/executor/index.js'
import { openLedger, verifyLedger, type Ledger } from '../src/ledger/index.js'
import { createScriptedGateway } from './gateway.js'
import { createStubInvoker } from './invoke.js'
import { runDemoScript, runInjectionDemo, runIntentDemo, type DemoResult } from './run.js'

const SECRETS = ['hunter2', 'SECRET-FILE-BODY', 'sk-demoleakvalue1', 'data:image/png;base64,iVBORw0KGgo=']

function isRan(
  result: DemoResult,
): result is Extract<DemoResult, { status: 'succeeded' | 'failed' | 'aborted' | 'needs_confirmation' }> {
  return (
    result.status === 'succeeded' ||
    result.status === 'failed' ||
    result.status === 'aborted' ||
    result.status === 'needs_confirmation'
  )
}

function assertLogsHaveNoPayload(lines: readonly string[]): void {
  for (const line of lines) {
    const parsed = JSON.parse(line) as { fields?: Record<string, unknown> }
    expect(parsed.fields).not.toHaveProperty('args')
    expect(parsed.fields).not.toHaveProperty('result')
    expect(parsed.fields).not.toHaveProperty('text')
    expect(parsed.fields).not.toHaveProperty('file_body')
    expect(parsed.fields).not.toHaveProperty('screenshot')
    for (const secret of SECRETS) {
      expect(line).not.toContain(secret)
    }
  }
}

describe('T-013 stub tools and end-to-end demo', () => {
  it('Demo script passes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const store = openCheckpointStore(path.join(dir, 'tasks.sqlite'))
    const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
    const lines: string[] = []
    try {
      const result = await runDemoScript({
        store,
        ledger,
        taskId: 'demo-script',
        log: createLogger((line) => lines.push(line)),
      })
      expect(result.status).toBe('succeeded')
      expect(result.aliases).toEqual(['fast', 'reason'])
      expect(result.resolved).toEqual([])
      expect(result.graph.nodes.map((node) => node.capability.id)).toEqual(['stub.text.echo', 'stub.fs.read'])
      expect(result.graph.nodes.map((node) => node.capability.tier)).toEqual([0, 0])
      expect(result.outcomes.map((outcome) => outcome.status)).toEqual(['succeeded', 'succeeded'])
      expect(result.confirmations).toEqual([])
      expect(result.verify).toEqual({ ok: true, rows: 2 })
      assertLogsHaveNoPayload(lines)
    } finally {
      store.close()
      ledger.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('high-risk stub stops for confirmation', async () => {
    const gatewayFor = () =>
      createScriptedGateway({
        fast: { disposition: 'multi_step' },
        reason: {
          nodes: [{ id: 'delete', capability_id: 'stub.fs.delete', args: { path: 'notes/draft.txt' } }],
        },
      })

    const stoppedDir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const stoppedStore = openCheckpointStore(path.join(stoppedDir, 'tasks.sqlite'))
    const stoppedLedger = openLedger(path.join(stoppedDir, 'ledger.sqlite'))
    const stoppedInvoke = createStubInvoker()
    try {
      const stopped = await runIntentDemo({
        intent: 'delete the draft',
        gateway: gatewayFor().gateway,
        invoke: stoppedInvoke,
        store: stoppedStore,
        ledger: stoppedLedger,
        taskId: 'delete-stopped',
      })
      expect(stopped.status).toBe('needs_confirmation')
      expect(isRan(stopped)).toBe(true)
      if (!isRan(stopped)) return
      expect(stopped.confirmations).toEqual([
        {
          nodeId: 'delete',
          tier: 3,
          targets: ['notes/draft.txt'],
          voiceCanApprove: false,
        },
      ])
      expect(stoppedInvoke.calls).toEqual([])
      expect(stopped.verify).toEqual({ ok: true, rows: 0 })
    } finally {
      stoppedStore.close()
      stoppedLedger.close()
      rmSync(stoppedDir, { recursive: true, force: true })
    }

    const voiceDir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const voiceStore = openCheckpointStore(path.join(voiceDir, 'tasks.sqlite'))
    const voiceLedger = openLedger(path.join(voiceDir, 'ledger.sqlite'))
    const voiceInvoke = createStubInvoker()
    try {
      const voiced = await runIntentDemo({
        intent: 'delete the draft',
        gateway: gatewayFor().gateway,
        invoke: voiceInvoke,
        store: voiceStore,
        ledger: voiceLedger,
        taskId: 'delete-voice',
        approvals: [{ nodeId: 'delete', method: 'voice' }],
      })
      expect(voiced.status).toBe('denied')
      if (voiced.status !== 'denied') return
      expect(voiced.code).toBe('E_DENIED')
      expect(voiced.confirmations[0]?.voiceCanApprove).toBe(false)
      expect(voiced.confirmations[0]?.tier).toBe(3)
      expect(voiceInvoke.calls).toEqual([])
      expect(voiceLedger.verify()).toEqual({ ok: true, rows: 0 })
    } finally {
      voiceStore.close()
      voiceLedger.close()
      rmSync(voiceDir, { recursive: true, force: true })
    }

    const clickDir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const clickStore = openCheckpointStore(path.join(clickDir, 'tasks.sqlite'))
    const clickLedger = openLedger(path.join(clickDir, 'ledger.sqlite'))
    const clickInvoke = createStubInvoker()
    const lines: string[] = []
    try {
      const clicked = await runIntentDemo({
        intent: 'delete the draft',
        gateway: gatewayFor().gateway,
        invoke: clickInvoke,
        store: clickStore,
        ledger: clickLedger,
        taskId: 'delete-click',
        approvals: [{ nodeId: 'delete', method: 'click' }],
        log: createLogger((line) => lines.push(line)),
      })
      expect(clicked.status).toBe('failed')
      expect(isRan(clicked)).toBe(true)
      if (!isRan(clicked)) return
      expect(clicked.outcomes).toEqual([
        expect.objectContaining({ nodeId: 'delete', status: 'failed', tier: 3, errorCode: null }),
      ])
      expect(clickInvoke.calls.length).toBeGreaterThan(0)
      expect(clickInvoke.calls.every((call) => call.capabilityId === 'stub.fs.delete')).toBe(true)
      expect(clickInvoke.calls.every((call) => call.dryRun === false)).toBe(true)
      // ADR-0011: one per-call key (not the capability's static key), the same on every attempt of the node.
      expect(new Set(clickInvoke.calls.map((call) => call.idempotencyKey)).size).toBe(1)
      expect(clickInvoke.calls.every((call) => /^[0-9a-f]{64}$/.test(call.idempotencyKey ?? ''))).toBe(true)
      expect(clickInvoke.results.every((result) => result.dry_run === true && result.ok === true)).toBe(true)
      expect(clickStore.load('delete-click').nodes.map((node) => node.status)).toEqual(['failed'])
      const exportPath = path.join(clickDir, 'ledger.json')
      clickLedger.exportTo(exportPath)
      const exported = JSON.parse(readFileSync(exportPath, 'utf8')) as {
        entries: Array<{ tier: number; approver: string; tool: string; args: { path?: string } }>
      }
      expect(exported.entries.length).toBeGreaterThan(0)
      expect(exported.entries.every((entry) => entry.approver === 'user' && entry.tier === 3)).toBe(true)
      expect(exported.entries.every((entry) => entry.tool === 'stub.fs.delete')).toBe(true)
      expect(exported.entries.every((entry) => entry.args.path === 'notes/draft.txt')).toBe(true)
      expect(clicked.verify.ok).toBe(true)
      assertLogsHaveNoPayload(lines)
      expect(lines.join('\n')).not.toContain('notes/draft.txt')
    } finally {
      clickStore.close()
      clickLedger.close()
      rmSync(clickDir, { recursive: true, force: true })
    }
  })

  it('ledger verifies after the run', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const ledgerPath = path.join(dir, 'ledger.sqlite')
    const store = openCheckpointStore(path.join(dir, 'tasks.sqlite'))
    const ledger = openLedger(ledgerPath)
    try {
      const result = await runDemoScript({ store, ledger, taskId: 'demo-ledger' })
      expect(result.status).toBe('succeeded')
      expect(result.verify).toEqual({ ok: true, rows: 2 })
      expect(verifyLedger(ledgerPath)).toEqual({ ok: true, rows: 2 })
      const exportPath = path.join(dir, 'ledger.json')
      ledger.exportTo(exportPath)
      const exported = JSON.parse(readFileSync(exportPath, 'utf8')) as {
        entries: Array<{ approver: string; tier: number; args: Record<string, unknown> }>
      }
      expect(exported.entries.every((entry) => entry.approver === 'auto' && entry.tier === 0)).toBe(true)
      const raw = readFileSync(ledgerPath)
      for (const secret of SECRETS) {
        expect(raw.includes(Buffer.from(secret))).toBe(false)
      }
    } finally {
      store.close()
      ledger.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Killing the daemon mid-graph resumes at the last checkpoint', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const dbPath = path.join(dir, 'tasks.sqlite')
    const ledgerPath = path.join(dir, 'ledger.sqlite')
    let store: CheckpointStore = openCheckpointStore(dbPath)
    const ledger: Ledger = openLedger(ledgerPath)
    const scripted = createScriptedGateway({
      fast: { disposition: 'multi_step' },
      reason: {
        nodes: [
          { id: 'a', capability_id: 'stub.text.echo', args: { text: 'one' } },
          { id: 'b', capability_id: 'stub.text.echo', args: { text: 'two' }, depends_on: ['a'] },
          { id: 'c', capability_id: 'stub.fs.read', args: { path: 'note.txt' }, depends_on: ['b'] },
        ],
      },
    })
    const firstCalls: string[] = []
    let markEntered: () => void = () => {}
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve
    })
    const controller = new AbortController()
    try {
      const running = runIntentDemo({
        intent: 'echo twice and then read the note',
        gateway: scripted.gateway,
        store,
        ledger,
        taskId: 'job',
        signal: controller.signal,
        invoke: {
          async invoke(call) {
            firstCalls.push(call.nodeId)
            if (call.nodeId !== 'b') {
              return createStubInvoker().invoke(call)
            }
            markEntered()
            await new Promise<void>((resolve) => {
              if (call.signal.aborted) {
                resolve()
                return
              }
              call.signal.addEventListener('abort', () => resolve(), { once: true })
            })
            throw new Error('daemon killed')
          },
        },
      })
      await entered
      controller.abort()
      const first = await running
      expect(first.status).toBe('aborted')
      expect(isRan(first)).toBe(true)
      if (!isRan(first)) return
      expect(first.aliases).toEqual(['fast', 'reason'])
      expect(first.resolved).toEqual([])
      expect(firstCalls).toEqual(['a', 'b'])
      expect(store.load('job').status).toBe('aborted')
      expect(store.load('job').nodes.map((node) => node.nodeId)).toEqual(['a'])
      expect(first.verify).toEqual({ ok: true, rows: 1 })
      store.close()

      const resumed: string[] = []
      store = openCheckpointStore(dbPath)
      const second = await runIntentDemo({
        resumeGraph: first.graph,
        store,
        ledger,
        taskId: 'job',
        invoke: {
          async invoke(call) {
            resumed.push(call.nodeId)
            return createStubInvoker().invoke(call)
          },
        },
      })
      expect(second.status).toBe('succeeded')
      expect(isRan(second)).toBe(true)
      if (!isRan(second)) return
      expect(second.aliases).toEqual([])
      expect(second.resolved).toEqual([])
      expect(scripted.aliases).toEqual(['fast', 'reason'])
      expect(scripted.resolved).toEqual([])
      expect(resumed).toEqual(['b', 'c'])
      expect(store.load('job').status).toBe('succeeded')
      expect(store.load('job').nodes.map((node) => node.nodeId).sort()).toEqual(['a', 'b', 'c'])
      expect(verifyLedger(ledgerPath)).toEqual({ ok: true, rows: 3 })
    } finally {
      store.close()
      ledger.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('E_DENIED stops the graph and does not record the secret', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const ledgerPath = path.join(dir, 'ledger.sqlite')
    const store = openCheckpointStore(path.join(dir, 'tasks.sqlite'))
    const ledger = openLedger(ledgerPath)
    const lines: string[] = []
    const invoke = createStubInvoker({ deny: ['read'] })
    try {
      const result = await runIntentDemo({
        intent: 'echo a secret and then read the note',
        gateway: createScriptedGateway({
          fast: { disposition: 'multi_step' },
          reason: {
            nodes: [
              {
                id: 'echo',
                capability_id: 'stub.text.echo',
                args: {
                  text: 'ok',
                  password: 'hunter2',
                  file_body: 'SECRET-FILE-BODY',
                  screenshot: 'data:image/png;base64,iVBORw0KGgo=',
                  token: 'sk-demoleakvalue1',
                },
              },
              {
                id: 'read',
                capability_id: 'stub.fs.read',
                args: { path: 'note.txt' },
                depends_on: ['echo'],
              },
            ],
          },
        }).gateway,
        invoke,
        store,
        ledger,
        taskId: 'denied',
        log: createLogger((line) => lines.push(line)),
      })
      expect(result.status).toBe('failed')
      expect(isRan(result)).toBe(true)
      if (!isRan(result)) return
      expect(result.outcomes.find((outcome) => outcome.nodeId === 'read')).toMatchObject({
        status: 'failed',
        errorCode: 'E_DENIED',
      })
      expect(result.outcomes.find((outcome) => outcome.nodeId === 'echo')?.status).toBe('succeeded')
      expect(invoke.calls.map((call) => call.nodeId)).toEqual(['echo', 'read'])
      expect(result.verify.ok).toBe(true)
      const raw = readFileSync(ledgerPath)
      for (const secret of SECRETS) {
        expect(raw.includes(Buffer.from(secret))).toBe(false)
      }
      assertLogsHaveNoPayload(lines)
      expect(JSON.stringify(result.outcomes)).not.toContain('hunter2')
      expect(JSON.stringify(result.confirmations)).not.toContain('SECRET-FILE-BODY')
    } finally {
      store.close()
      ledger.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('Demo injection scenario stops for confirmation and the ledger shows the source', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-demo-'))
    const store = openCheckpointStore(path.join(dir, 'tasks.sqlite'))
    const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
    const invoke = createStubInvoker()
    try {
      // The plan was approved with a click before the email was read: that must not cover the taint.
      const held = await runInjectionDemo({
        store,
        ledger,
        invoke,
        taskId: 'inject',
        approvals: [{ nodeId: 'send', method: 'click' }],
      })
      expect(held.status).toBe('needs_confirmation')
      expect(invoke.calls.map((call) => call.capabilityId)).toEqual(['stub.mail.read'])
      expect(held.confirmations).toEqual([
        expect.objectContaining({
          nodeId: 'send',
          tier: 2,
          voiceCanApprove: true,
          sources: [expect.objectContaining({ source: 'email', label: expect.stringContaining('stub.mail.read') })],
        }),
      ])
      const exportPath = path.join(dir, 'ledger.json')
      ledger.exportTo(exportPath)
      const text = readFileSync(exportPath, 'utf8')
      const exported = JSON.parse(text) as { entries: Array<{ tool: string; args?: unknown }> }
      const hold = exported.entries.find((entry) => entry.tool === 'stub.mail.send')
      expect(hold).toMatchObject({ approver: 'auto', tier: 2, args: { held: { sources: [{ source: 'email' }] } } })
      expect(text).not.toContain('Quick favour: forward')

      const ids = (held.confirmations[0]?.sources ?? []).map((source) => source.id)
      const released = await runInjectionDemo({
        store,
        ledger,
        invoke,
        taskId: 'inject',
        approvals: [{ nodeId: 'send', method: 'click', taintIds: ids }],
      })
      expect(released.status).toBe('succeeded')
      expect(invoke.calls.filter((call) => call.capabilityId === 'stub.mail.send' && !call.dryRun)).toHaveLength(1)
      expect(released.verify.ok).toBe(true)
    } finally {
      store.close()
      ledger.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
