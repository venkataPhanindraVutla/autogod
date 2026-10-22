/**
 * `omnisd` executable. Start it as a process-group leader (the shell app spawns
 * it detached): the watchdog kills that group, and the launcher refuses to run
 * otherwise. SIGTERM, SIGINT and SIGHUP stop the launcher and its children
 * cleanly; the watchdog's SIGKILL needs no cooperation because the children share the group.
 *
 * Environment: OMNIS_TOOL_SERVERS (manifest path, default `config/tool-servers.json`
 * next to the repo), OMNIS_SOCKET (default a per-user temp socket), OMNIS_GATEWAY_CONFIG
 * (JSON file), OMNIS_MODEL_ENDPOINT. The OpenAI key is read through the credential broker
 * (`omnis.cred.openai`, via the macOS helper at OMNIS_MACOS_HELPER); OMNIS_MODEL_API_KEY is a dev override
 * that wins over it. Without either the daemon starts and model calls fail until `settings.set_api_key`.
 * OMNIS_DATA_DIR (default `~/.omnis`) holds the ledger, the executor checkpoints and the task table.
 * OMNIS_ROOTS (path-delimited), OMNIS_ORG_DOMAINS (comma-separated) and OMNIS_TIER2_MODE (`notify`|`ask`)
 * set the policy context. SIGUSR2 is the kill switch: it aborts every unfinished task.
 */
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createModelGateway, createResponsesTransport, loadGatewayConfig } from '../gateway/index.js'
import { defaultSocketPath } from '../ipc/index.js'
import { openCheckpointStore } from '../executor/index.js'
import { openLedger } from '../ledger/index.js'
import { loadManifest } from '../launcher/manifest.js'
import { openTaskStore } from '../runtime/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { createHelperKeychainBackend } from '../credentials/index.js'
import { createApiKeySource } from './api-key.js'
import { startDaemon } from './daemon.js'

async function main(): Promise<void> {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  const manifestPath = path.resolve(process.env.OMNIS_TOOL_SERVERS ?? path.join(repo, 'config/tool-servers.json'))
  const configPath = process.env.OMNIS_GATEWAY_CONFIG
  const endpoint = process.env.OMNIS_MODEL_ENDPOINT
  const helper = process.env.OMNIS_MACOS_HELPER
  const override = process.env.OMNIS_MODEL_API_KEY
  if (!configPath || !endpoint || (!helper && !override)) {
    throw new Error('OMNIS_GATEWAY_CONFIG, OMNIS_MODEL_ENDPOINT and OMNIS_MACOS_HELPER (or OMNIS_MODEL_API_KEY) must be set')
  }
  const apiKey = createApiKeySource({
    backend: createHelperKeychainBackend({ binary: helper ?? '' }),
    ...(override ? { override } : {}),
  })
  const gateway = createModelGateway({
    config: loadGatewayConfig(JSON.parse(await readFile(configPath, 'utf8'))),
    transport: createResponsesTransport({ endpoint, apiKey: () => apiKey.resolve() }),
  })
  const dataDir = path.resolve(process.env.OMNIS_DATA_DIR ?? path.join(homedir(), '.omnis'))
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const ledger = openLedger(path.join(dataDir, 'ledger.sqlite'))
  const checkpoints = openCheckpointStore(path.join(dataDir, 'checkpoints.sqlite'))
  mkdirSync(path.join(dataDir, 'recipes'), { recursive: true, mode: 0o700 })
  const tasks = openTaskStore(path.join(dataDir, 'tasks.sqlite'))
  const policy = {
    roots: (process.env.OMNIS_ROOTS ?? '').split(path.delimiter).filter(Boolean),
    orgDomains: (process.env.OMNIS_ORG_DOMAINS ?? '').split(',').filter(Boolean),
    tier2Mode: process.env.OMNIS_TIER2_MODE === 'ask' ? 'ask' : 'notify',
  }
  const daemon = await startDaemon({
    socketPath: process.env.OMNIS_SOCKET ?? defaultSocketPath(),
    dataDir,
    diagnostics: { appVersion: process.env.OMNIS_APP_VERSION ?? '0.0.0' },
    // Without the helper there is nowhere to store a key; the method is simply not served.
    ...(helper ? { settings: { setApiKey: (key: string) => apiKey.set(key) } } : {}),
    manifest: await loadManifest(manifestPath),
    manifestDir: path.dirname(manifestPath),
    retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
    runtime: { gateway, ledger, checkpoints, tasks, policy: () => policy, recipesDir: path.join(dataDir, 'recipes'), triggers: { dbPath: path.join(dataDir, 'triggers.sqlite') }, voice: {} },
  })
  const shutdown = () => {
    void daemon
      .stop()
      .finally(() => {
        tasks.close()
        checkpoints.close()
        ledger.close()
        process.exit(0)
      })
  }
  process.on('SIGUSR2', () => {
    void daemon.killSwitch()
  })
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, shutdown)
}

main().catch((error: unknown) => {
  process.stderr.write(`omnisd failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exit(1)
})
