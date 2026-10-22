import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ModelGateway } from '../gateway/index.js'
import { callMethod, rpcCall } from '../ipc/index.js'
import { openCheckpointStore } from '../executor/index.js'
import { openLedger } from '../ledger/index.js'
import { openTaskStore } from '../runtime/index.js'
import { writeFakeScripts } from '../launcher/fake-server.js'
import { parseManifest } from '../launcher/manifest.js'
import { ensureRuntimeDir } from '../launcher/runtime-dir.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { startDaemon, type Daemon } from './daemon.js'

const scripts = writeFakeScripts()
const dirs: string[] = []
const daemons: Daemon[] = []

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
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
  async complete(_alias, input) {
    z.object({ input: z.string() }).parse(input)
    return { alias: 'embed', model: 'alias-embed', output: { embedding: [1, 0] }, usage: { inputTokens: 1, outputTokens: 0 }, store: false }
  },
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 8000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('omnisd start path', () => {
  it('daemon start starts the launcher; daemon stop leaves no child, socket or heartbeat behind', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-daemon-test-'))
    dirs.push(dir)
    const log = path.join(dir, 'child.log')
    const socketPath = path.join(dir, 'd.sock')
    const manifest = parseManifest({
      version: 1,
      servers: [
        { id: 'one', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["one.state.read"]', FAKE_LOG: log } },
        { id: 'two', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["two.state.read"]', FAKE_LOG: log } },
      ],
    })
    const runtime = ensureRuntimeDir({ baseDir: dir })
    const daemon = await startDaemon({
      socketPath,
      manifest,
      manifestDir: scripts.dir,
      retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
      launcher: { runtime, resolvePgid: async () => 4242, processPid: 4242 },
    })
    daemons.push(daemon)

    expect(daemon.launcher.status().map((s) => s.state)).toEqual(['up', 'up'])
    expect(await rpcCall(socketPath, 'ping')).toEqual({ pong: true })
    const pids = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { pid: number }).pid)
    expect(pids).toHaveLength(2)
    expect(pids.every(alive)).toBe(true)
    expect(existsSync(runtime.heartbeatPath)).toBe(true)

    await daemon.stop()
    await until(() => pids.every((pid) => !alive(pid)))
    expect(existsSync(socketPath)).toBe(false)
    expect(existsSync(runtime.heartbeatPath)).toBe(false)
  })

  it('a failed launcher start leaves no socket', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-daemon-test-'))
    dirs.push(dir)
    const socketPath = path.join(dir, 'd.sock')
    const manifest = parseManifest({
      version: 1,
      servers: [{ id: 'ghost', command: '/nonexistent/omnis-tool', enabled: true }],
    })
    await expect(
      startDaemon({
        socketPath,
        manifest,
        manifestDir: dir,
        retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
        launcher: { runtime: ensureRuntimeDir({ baseDir: dir }), resolvePgid: async () => 4242, processPid: 4242 },
      }),
    ).rejects.toMatchObject({ code: 'E_SERVER_START' })
    expect(existsSync(socketPath)).toBe(false)
  })

  it('with a runtime, the daemon serves the task API and exposes launcher contracts for recipes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-daemon-test-'))
    dirs.push(dir)
    const socketPath = path.join(dir, 'd.sock')
    const manifest = parseManifest({
      version: 1,
      servers: [{ id: 'one', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["one.state.read"]', FAKE_LOG: path.join(dir, 'c.log') } }],
    })
    const ledger = openLedger(path.join(dir, 'ledger.sqlite'))
    const checkpoints = openCheckpointStore(path.join(dir, 'cp.sqlite'))
    const tasks = openTaskStore(path.join(dir, 'tasks.sqlite'))
    const daemon = await startDaemon({
      socketPath,
      manifest,
      manifestDir: scripts.dir,
      retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
      launcher: { runtime: ensureRuntimeDir({ baseDir: dir }), resolvePgid: async () => 4242, processPid: 4242 },
      runtime: { gateway, ledger, checkpoints, tasks, recipesDir: path.join(dir, 'recipes'), triggers: { dbPath: path.join(dir, 'triggers.sqlite') } },
    })
    daemons.push(daemon)
    expect(await callMethod(socketPath, 'task.list', { limit: 5 })).toEqual({ tasks: [] })
    const { trigger } = await callMethod(socketPath, 'trigger.create', { name: 'later', config: { kind: 'timer', at: '2030-01-01T00:00:00Z' }, target: { kind: 'text', text: 'hello' }, method: 'click' })
    expect(trigger.enabled).toBe(false)
    expect((await callMethod(socketPath, 'trigger.list', {})).triggers.map((item) => item.id)).toEqual([trigger.id])
    expect(daemon.launcher.contracts().map((item) => [item.capability.id, item.inputSchema])).toEqual([['one.state.read', { type: 'object' }]])
    expect(await daemon.killSwitch()).toBe(0)
    await daemon.stop()
    tasks.close()
    checkpoints.close()
    ledger.close()
  })
})

describe('T-403 daemon.halt through the daemon', () => {
  it('an authenticated halt reaches the task runtime kill switch; without the token the connection is closed', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-daemon-test-'))
    dirs.push(dir)
    const socketPath = path.join(dir, 'h.sock')
    const manifest = parseManifest({
      version: 1,
      servers: [{ id: 'one', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["one.state.read"]' } }],
    })
    process.env.OMNIS_IPC_TOKEN = 'k'.repeat(64)
    try {
      const daemon = await startDaemon({
        socketPath,
        manifest,
        manifestDir: scripts.dir,
        retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
        launcher: { runtime: ensureRuntimeDir({ baseDir: dir }), resolvePgid: async () => 4242, processPid: 4242 },
      })
      daemons.push(daemon)
      // No task runtime here, so nothing is running: the call still proves the wiring and the answer shape.
      await expect(rpcCall(socketPath, 'daemon.halt', undefined, { token: 'k'.repeat(64) })).resolves.toEqual({ halted: true, aborted: 0 })
      await expect(rpcCall(socketPath, 'daemon.halt', undefined, { token: 'x' })).rejects.toThrow(/closed/)
    } finally {
      delete process.env.OMNIS_IPC_TOKEN
    }
  })
})
