import { readFileSync } from 'node:fs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { ModelGateway } from '../gateway/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { startLauncher } from './launcher.js'
import { ensureRuntimeDir } from './runtime-dir.js'
import { parseManifest } from './manifest.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const temp = mkdtempSync(path.join(tmpdir(), 'omnis-manifest-smoke-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

const gateway: ModelGateway = {
  resolve: () => 'alias-embed',
  spentTokens: () => 0,
  async complete(_alias, input) {
    z.object({ input: z.string() }).parse(input)
    return { alias: 'embed', model: 'alias-embed', output: { embedding: [1, 0] }, usage: { inputTokens: 1, outputTokens: 0 }, store: false }
  },
}

describe('committed manifest (config/tool-servers.json)', () => {
  it('opts live GUI input in for gui-automation and native-os only', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    const live = manifest.servers.filter((server) => server.env.OMNIS_GUI_LIVE !== undefined)
    expect(live.map((server) => server.id).sort()).toEqual(['gui-automation', 'native-os'])
    for (const server of live) expect(server.env.OMNIS_GUI_LIVE).toBe('1')
  })

  it('starts every server entry, lists valid capabilities and finds no duplicate ids across servers', async () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    // Listing only: the helper and Chromium paths are fake, so no tool call can reach the OS.
    const env = { PATH: process.env.PATH, HOME: temp, OMNIS_MACOS_HELPER: path.join(temp, 'no-helper'), OMNIS_CHROMIUM_PATH: path.join(temp, 'no-chromium') }
    const launcher = await startLauncher({
      manifest: { ...manifest, watchdog: undefined, servers: manifest.servers.map(({ env: { OMNIS_GUI_LIVE: _live, ...env }, ...server }) => ({ ...server, env, enabled: true })) },
      manifestDir: path.join(REPO, 'config'),
      index: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
      runtime: ensureRuntimeDir({ baseDir: temp }),
      env,
      resolvePgid: async () => 4242,
      processPid: 4242,
      requestTimeoutMs: 60_000,
    })
    try {
      const status = launcher.status()
      expect(status.map((s) => s.state)).toEqual(manifest.servers.map(() => 'up'))
      for (const entry of status) expect(entry.capabilityIds.length, entry.id).toBeGreaterThan(0)
      const ids = launcher.capabilities().map((c) => c.id)
      expect(new Set(ids).size).toBe(ids.length)
    } finally {
      await launcher.stop()
    }
  }, 120_000)
})
