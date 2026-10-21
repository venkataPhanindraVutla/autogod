/**
 * `omnisd` executable. Start it as a process-group leader (the shell app spawns
 * it detached): the watchdog kills that group, and the launcher refuses to run
 * otherwise. SIGTERM, SIGINT and SIGHUP stop the launcher and its children
 * cleanly; the watchdog's SIGKILL needs no cooperation because the children share the group.
 *
 * Environment: OMNIS_TOOL_SERVERS (manifest path, default `config/tool-servers.json`
 * next to the repo), OMNIS_SOCKET (default a per-user temp socket), OMNIS_GATEWAY_CONFIG
 * (JSON file), OMNIS_MODEL_ENDPOINT and OMNIS_MODEL_API_KEY for the embed alias.
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createModelGateway, createResponsesTransport, loadGatewayConfig } from '../gateway/index.js'
import { defaultSocketPath } from '../ipc/index.js'
import { loadManifest } from '../launcher/manifest.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { startDaemon } from './daemon.js'

async function main(): Promise<void> {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  const manifestPath = path.resolve(process.env.OMNIS_TOOL_SERVERS ?? path.join(repo, 'config/tool-servers.json'))
  const configPath = process.env.OMNIS_GATEWAY_CONFIG
  const endpoint = process.env.OMNIS_MODEL_ENDPOINT
  const apiKey = process.env.OMNIS_MODEL_API_KEY
  if (!configPath || !endpoint || !apiKey) {
    throw new Error('OMNIS_GATEWAY_CONFIG, OMNIS_MODEL_ENDPOINT and OMNIS_MODEL_API_KEY must be set')
  }
  const gateway = createModelGateway({
    config: loadGatewayConfig(JSON.parse(await readFile(configPath, 'utf8'))),
    transport: createResponsesTransport({ endpoint, apiKey }),
  })
  const daemon = await startDaemon({
    socketPath: process.env.OMNIS_SOCKET ?? defaultSocketPath(),
    manifest: await loadManifest(manifestPath),
    manifestDir: path.dirname(manifestPath),
    retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
  })
  const shutdown = () => {
    void daemon.stop().finally(() => process.exit(0))
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, shutdown)
}

main().catch((error: unknown) => {
  process.stderr.write(`omnisd failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exit(1)
})
