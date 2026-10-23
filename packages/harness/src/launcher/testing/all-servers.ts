import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ModelGateway } from '../../gateway/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../../retriever/index.js'
import { startLauncher, type Launcher } from '../launcher.js'
import { parseManifest } from '../manifest.js'
import { ensureRuntimeDir } from '../runtime-dir.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..')

/** Embeddings only: the launcher indexes capability descriptions and calls nothing else. */
const gateway = {
  resolve: () => 'alias-embed',
  spentTokens: () => 0,
  async embed() {
    return [1, 0]
  },
  async embedMany(texts: string[]) {
    return texts.map(() => [1, 0])
  },
  async complete() {
    return { alias: 'embed' as const, model: 'alias-embed', output: { embedding: [1, 0] }, usage: { inputTokens: 1, outputTokens: 0 }, store: false }
  },
} as unknown as ModelGateway

/**
 * Test support: every server of the committed manifest, enabled, as real MCP children. The helper and Chromium paths
 * are fake, so a call cannot reach the OS; listings and dry runs work.
 */
export async function startAllServers(temp: string): Promise<Launcher> {
  const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
  const env = { PATH: process.env.PATH, HOME: temp, OMNIS_NATIVE_HELPER: path.join(temp, 'no-helper'), OMNIS_CHROMIUM_PATH: path.join(temp, 'no-chromium') }
  return startLauncher({
    manifest: { ...manifest, watchdog: undefined, servers: manifest.servers.map(({ env: { OMNIS_GUI_LIVE: _live, ...rest }, ...server }) => ({ ...server, env: rest, enabled: true })) },
    manifestDir: path.join(REPO, 'config'),
    index: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
    runtime: ensureRuntimeDir({ baseDir: temp }),
    env,
    resolvePgid: async () => 4242,
    processPid: 4242,
    requestTimeoutMs: 60_000,
  })
}
