import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createHelperKeychainBackend } from '../credentials/index.js'
import { buildHelperForTest } from '../credentials/helper-binary.test-support.js'
import { createResponsesTransport } from '../gateway/index.js'
import { callMethod, rpcCall } from '../ipc/index.js'
import { writeFakeScripts } from '../launcher/fake-server.js'
import { parseManifest } from '../launcher/manifest.js'
import { ensureRuntimeDir } from '../launcher/runtime-dir.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import type { ModelGateway } from '../gateway/index.js'
import { createApiKeySource } from './api-key.js'
import { startDaemon, type Daemon } from './daemon.js'

// T-023a item 1. Fixture-mode helper only; never the real Keychain.
const SECRET = 'sk-fixture-only-key-8841'
const scripts = writeFakeScripts()
let binary = ''
let dir = ''
const daemons: Daemon[] = []

// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  binary = await buildHelperForTest()
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-apikey-'))
}, 240_000)
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop()
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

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

describe.skipIf(process.platform !== 'darwin')('T-023a item 1: the OpenAI key lives in the Keychain', () => {
  it('resolve reads omnis.cred.openai through the broker; OMNIS_MODEL_API_KEY overrides and is never stored', async () => {
    const fixturePath = path.join(dir, 'resolve.json')
    const backend = createHelperKeychainBackend({ binary, fixturePath, timeoutMs: 20_000 })
    const source = createApiKeySource({ backend })
    await expect(source.resolve()).rejects.toThrow()
    await source.set(SECRET)
    expect(await source.resolve()).toBe(SECRET)
    expect(readFileSync(fixturePath, 'utf8')).toContain('"service":"omnis.cred.openai"')
    const overridden = createApiKeySource({ backend: createHelperKeychainBackend({ binary, fixturePath: path.join(dir, 'override.json'), timeoutMs: 20_000 }), override: 'sk-dev-override' })
    expect(await overridden.resolve()).toBe('sk-dev-override')
    expect(await createHelperKeychainBackend({ binary, fixturePath: path.join(dir, 'override.json') }).read('openai')).toBeNull()
  })

  it('the transport reads the key per call, so a key set after start-up is used', async () => {
    const backend = createHelperKeychainBackend({ binary, fixturePath: path.join(dir, 'transport.json'), timeoutMs: 20_000 })
    const source = createApiKeySource({ backend })
    const seen: string[] = []
    const transport = createResponsesTransport({
      endpoint: 'https://example.invalid/v1/responses',
      apiKey: () => source.resolve(),
      fetchImpl: (async (_url: unknown, init: { headers: Record<string, string> }) => {
        seen.push(init.headers.authorization ?? '')
        return new Response(JSON.stringify({ output: [], usage: { input_tokens: 1, output_tokens: 1 } }))
      }) as unknown as typeof fetch,
    })
    const request = { model: 'm', input: 'x', store: false as const, signal: new AbortController().signal }
    const missing = await transport.complete(request).catch((error: unknown) => error)
    expect(missing).toMatchObject({ code: 'E_UNSUPPORTED', message: 'model API key is not available' })
    expect(seen).toEqual([])
    await source.set(SECRET)
    await transport.complete(request)
    expect(seen).toEqual([`Bearer ${SECRET}`])
  })

  it('settings.set_api_key stores through the broker path once and never returns or logs the key', async () => {
    const fixturePath = path.join(dir, 'ipc.json')
    const backend = createHelperKeychainBackend({ binary, fixturePath, timeoutMs: 20_000 })
    const source = createApiKeySource({ backend })
    const lines: string[] = []
    const log = { info: (...a: unknown[]) => void lines.push(JSON.stringify(a)), error: (...a: unknown[]) => void lines.push(JSON.stringify(a)) }
    const socketPath = path.join(dir, 'd.sock')
    const daemon = await startDaemon({
      socketPath,
      manifest: parseManifest({ version: 1, servers: [{ id: 'one', command: process.execPath, args: [scripts.server], enabled: true, env: { FAKE_CAPS: '["one.state.read"]', FAKE_LOG: path.join(dir, 'c.log') } }] }),
      manifestDir: scripts.dir,
      retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
      launcher: { runtime: ensureRuntimeDir({ baseDir: dir }), resolvePgid: async () => 4242, processPid: 4242 },
      settings: { setApiKey: (key) => source.set(key) },
      log: log as never,
    })
    daemons.push(daemon)
    const result = await callMethod(socketPath, 'settings.set_api_key', { key: SECRET, method: 'click' })
    expect(result).toEqual({ stored: true })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(await source.resolve()).toBe(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)
    // Voice is not an accepted method, and a rejected call does not echo the key either.
    const rejected = await rpcCall(socketPath, 'settings.set_api_key', { key: SECRET, method: 'voice' }).catch((error: unknown) => error)
    expect(rejected).toBeInstanceOf(Error)
    expect(String((rejected as Error).message)).not.toContain(SECRET)
    expect(JSON.stringify(rejected)).not.toContain(SECRET)
  })
})
