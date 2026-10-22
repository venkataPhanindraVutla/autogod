/**
 * T-406: the Windows plans against the tool contracts. Windows is never run here; this checks that the arguments of
 * every grade-A Windows golden node are accepted by the input schema the real tool server publishes (the contract
 * the launcher indexes), so a plan cannot drift from the tool code. The native-os tools publish a partial JSON
 * schema (their own parser is richer), so those nodes are checked by calling the tool in `phase4-windows-plans.test.ts`
 * in the native-os server package.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { windowsGradeANodes } from '../../../evals/golden-tasks/src/test-support/phase4-platforms.js'
import type { ModelGateway } from '../gateway/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { startLauncher } from './launcher.js'
import { parseManifest } from './manifest.js'
import { ensureRuntimeDir } from './runtime-dir.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const temp = mkdtempSync(path.join(tmpdir(), 'omnis-p4-win-'))
afterAll(() => rmSync(temp, { recursive: true, force: true }))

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

describe('T-406 Windows grade-A plans against the published tool schemas', () => {
  it('every non-native node of every grade-A Windows task is accepted by its tool input schema', async () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    // Listing only: the helper and Chromium paths are fake, so no tool call can reach the OS.
    const env = { PATH: process.env.PATH, HOME: temp, OMNIS_NATIVE_HELPER: path.join(temp, 'no-helper'), OMNIS_CHROMIUM_PATH: path.join(temp, 'no-chromium') }
    const launcher = await startLauncher({
      manifest: { ...manifest, watchdog: undefined, servers: manifest.servers.map(({ env: { OMNIS_GUI_LIVE: _live, ...rest }, ...server }) => ({ ...server, env: rest, enabled: true })) },
      manifestDir: path.join(REPO, 'config'),
      index: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
      runtime: ensureRuntimeDir({ baseDir: temp }),
      env,
      resolvePgid: async () => 4242,
      processPid: 4242,
      requestTimeoutMs: 60_000,
    })
    try {
      const schemas = new Map(launcher.contracts().map((item) => [item.capability.id, item.inputSchema]))
      const nodes = windowsGradeANodes()
      expect(nodes.length).toBeGreaterThan(35)
      const rejected: string[] = []
      let checked = 0
      for (const node of nodes) {
        if (node.capability.startsWith('native.') || node.capability.startsWith('util.')) continue
        const schema = schemas.get(node.capability)
        if (!schema || typeof schema !== 'object') {
          rejected.push(`${node.task.id}/${node.nodeId}: ${node.capability} publishes no input schema`)
          continue
        }
        const { $schema: _draft, ...rest } = schema as Record<string, unknown>
        const parsed = z.fromJSONSchema(rest as never).safeParse(node.args)
        checked += 1
        if (!parsed.success) rejected.push(`${node.task.id}/${node.nodeId}: ${node.capability} ${parsed.error.issues.map((issue) => `${issue.path.join('.')} ${issue.message}`).join('; ')}`)
      }
      expect(rejected).toEqual([])
      expect(checked).toBeGreaterThanOrEqual(30)
      // A control: the validator does reject an argument the tool does not take.
      const search = schemas.get('files.search.query') as Record<string, unknown>
      const { $schema: _draft, ...searchSchema } = search
      expect(z.fromJSONSchema(searchSchema as never).safeParse({ path: 'C:\\x', roots: ['C:\\x'], tier: 0 }).success).toBe(false)
    } finally {
      await launcher.stop()
    }
  }, 120_000)
})
