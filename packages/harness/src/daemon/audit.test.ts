import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ModelGateway } from '../gateway/index.js'
import { callMethod, rpcCall, IPC_METHODS } from '../ipc/index.js'
import { openCheckpointStore } from '../executor/index.js'
import { ledgerNode, openLedger } from '../ledger/index.js'
import { openTaskStore } from '../runtime/index.js'
import { writeFakeScripts } from '../launcher/fake-server.js'
import { parseManifest } from '../launcher/manifest.js'
import { ensureRuntimeDir } from '../launcher/runtime-dir.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { startDaemon, type Daemon } from './daemon.js'

const scripts = writeFakeScripts()
const dirs: string[] = []
const daemons: Daemon[] = []
const closers: Array<() => void> = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
  for (const close of closers.splice(0)) close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const gateway: ModelGateway = {
  resolve: () => 'alias-embed',
  spentTokens: () => 0,
  async embed(text, options) {
    return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
  },
  async embedMany(texts, options) {
    return Promise.all(texts.map((text) => this.embed(text, options)))
  },
  async complete() {
    return { alias: 'embed', model: 'alias-embed', output: { embedding: [1, 0] }, usage: { inputTokens: 1, outputTokens: 0 }, store: false }
  },
}

async function start() {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-audit-test-'))
  dirs.push(dir)
  const socketPath = path.join(dir, 'd.sock')
  const ledgerPath = path.join(dir, 'ledger.sqlite')
  const ledger = openLedger(ledgerPath)
  const checkpoints = openCheckpointStore(path.join(dir, 'cp.sqlite'))
  const tasks = openTaskStore(path.join(dir, 'tasks.sqlite'))
  closers.push(() => {
    tasks.close()
    checkpoints.close()
    ledger.close()
  })
  for (let index = 1; index <= 5; index += 1) {
    ledger.append({
      timestamp: `2026-10-20T12:00:0${index}Z`,
      node: ledgerNode(index <= 2 ? 'ta' : 'tb', `n${index}`),
      tool: 'fs.read',
      args: { path: '~/a.txt', token: 'abc' },
      result: { ok: true },
      rung: 'T0',
      tier: 0,
      approver: 'auto',
    })
  }
  const daemon = await startDaemon({
    socketPath,
    dataDir: dir,
    diagnostics: { appVersion: '0.1.0' },
    manifest: parseManifest({ version: 1, servers: [{ id: 'one', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["one.state.read"]', FAKE_LOG: path.join(dir, 'c.log') } }] }),
    manifestDir: scripts.dir,
    retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
    launcher: { runtime: ensureRuntimeDir({ baseDir: dir }), resolvePgid: async () => 4242, processPid: 4242 },
    runtime: { gateway, ledger, checkpoints, tasks, recipesDir: path.join(dir, 'recipes') },
  })
  daemons.push(daemon)
  return { dir, socketPath, ledgerPath, daemon }
}

describe('T-503 ledger and diagnostics over IPC', () => {
  it('ledger.page pages newest first, filters by task and returns redacted records', async () => {
    const { socketPath } = await start()
    const page = await callMethod(socketPath, 'ledger.page', { limit: 2 })
    expect(page.records.map((row) => row.seq)).toEqual([5, 4])
    expect(page.next_before_seq).toBe(4)
    expect(JSON.stringify(page.records)).not.toContain('"abc"')
    const rest = await callMethod(socketPath, 'ledger.page', { limit: 100, before_seq: 4, task_id: 'ta' })
    expect(rest.records.map((row) => row.seq)).toEqual([2, 1])
    await expect(rpcCall(socketPath, 'ledger.page', { limit: 101 })).rejects.toMatchObject({ rpcCode: -32602 })
    await expect(rpcCall(socketPath, 'ledger.page', { limit: 5, path: '/etc/passwd' })).rejects.toMatchObject({ rpcCode: -32602 })
  })

  it('ledger.verify says Verified, then reports the broken row', async () => {
    const { socketPath, ledgerPath } = await start()
    expect(await callMethod(socketPath, 'ledger.verify', {})).toEqual({ ok: true, rows: 5 })
    const db = new DatabaseSync(ledgerPath)
    db.exec('DROP TRIGGER ledger_no_update')
    db.prepare("UPDATE ledger SET tool = 'fs.delete' WHERE seq = 3").run()
    db.close()
    expect(await callMethod(socketPath, 'ledger.verify', {})).toEqual({ ok: false, seq: 3, reason: 'hash mismatch' })
  })

  it('ledger.export writes JSONL under <dataDir>/exports; the caller cannot choose the path', async () => {
    const { socketPath, dir } = await start()
    await expect(rpcCall(socketPath, 'ledger.export', { path: '/tmp/x.jsonl' })).rejects.toMatchObject({ rpcCode: -32602 })
    const result = await callMethod(socketPath, 'ledger.export', {})
    expect(result.rows).toBe(5)
    expect(path.dirname(result.path)).toBe(path.join(dir, 'exports'))
    expect(path.basename(result.path)).toMatch(/^ledger-\d{8}T\d{9}Z\.jsonl$/)
    expect(readFileSync(result.path, 'utf8').trimEnd().split('\n')).toHaveLength(5)
  })

  it('settings.diagnostics is click or key only; off by default; export lands beside the ledger export', async () => {
    const { socketPath, dir, daemon } = await start()
    expect(await callMethod(socketPath, 'diagnostics.status', {})).toEqual({ enabled: false, events: 0, bytes: 0 })
    await expect(rpcCall(socketPath, 'settings.diagnostics', { enabled: true, method: 'voice' })).rejects.toMatchObject({ rpcCode: -32602 })
    await expect(rpcCall(socketPath, 'settings.diagnostics', { enabled: true })).rejects.toMatchObject({ rpcCode: -32602 })
    expect(daemon.diagnostics?.isEnabled()).toBe(false)
    expect(existsSync(path.join(dir, 'diagnostics.jsonl'))).toBe(false)
    expect((await callMethod(socketPath, 'settings.diagnostics', { enabled: true, method: 'click' })).enabled).toBe(true)
    daemon.diagnostics?.record({ kind: 'task.created' })
    const bundle = await callMethod(socketPath, 'diagnostics.export', {})
    expect(bundle.events).toBe(1)
    expect(path.dirname(bundle.path)).toBe(path.join(dir, 'exports'))
  })

  it('the new methods are part of IPC_METHODS (the Rust allowlist is generated from it)', () => {
    for (const name of ['ledger.page', 'ledger.verify', 'ledger.export', 'settings.diagnostics', 'diagnostics.status', 'diagnostics.export']) {
      expect(Object.keys(IPC_METHODS)).toContain(name)
    }
  })
})
