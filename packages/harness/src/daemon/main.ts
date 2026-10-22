/**
 * `omnisd` executable. Start it as a process-group leader (the shell app spawns
 * it detached): the watchdog kills that group, and the launcher refuses to run
 * otherwise. SIGTERM, SIGINT and SIGHUP stop the launcher and its children
 * cleanly; the watchdog's SIGKILL needs no cooperation because the children share the group.
 *
 * Environment: OMNIS_TOOL_SERVERS (manifest path, default `config/tool-servers.json`
 * next to the repo), OMNIS_SOCKET (default `ipcAddress('omnisd')`: a socket in the runtime dir, a named
 * pipe on Windows), OMNIS_IPC_TOKEN (the shell's per-launch secret; connections must open with `ipc.hello`), OMNIS_GATEWAY_CONFIG
 * (JSON file), OMNIS_MODEL_ENDPOINT. The OpenAI key is read through the credential broker
 * (`omnis.cred.openai`, via the native helper at OMNIS_NATIVE_HELPER, alias OMNIS_MACOS_HELPER); OMNIS_MODEL_API_KEY is a dev override
 * that wins over it. Without either the daemon starts and model calls fail until `settings.set_api_key`.
 * OMNIS_DATA_DIR (default `dataDir()`, ADR-0010) holds the ledger, the executor checkpoints and the task table.
 * OMNIS_ROOTS (a JSON array of absolute paths), OMNIS_ORG_DOMAINS (comma-separated) and OMNIS_TIER2_MODE (`notify`|`ask`)
 * set the policy context. OMNIS_PARENT_PID (the shell's pid) makes the daemon shut down gracefully when that process is gone. SIGUSR2 (and the authenticated `daemon.halt` call) is the kill switch: it aborts every unfinished task.
 */
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir as platformDataDir, helperBinary, ipcAddress, runtimeDir } from '@omnis/shared/platform'
import { createModelGateway, createResponsesTransport, loadGatewayConfig } from '../gateway/index.js'
import { openCheckpointStore } from '../executor/index.js'
import { openLedger } from '../ledger/index.js'
import { loadManifest } from '../launcher/manifest.js'
import { openTaskStore } from '../runtime/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { createHelperKeychainBackend, createKeychainAdapter } from '../credentials/index.js'
import { createApiKeySource } from './api-key.js'
import { startDaemon } from './daemon.js'
import { parsePid, watchParent } from './parent-watch.js'
import { parseRoots } from './roots.js'

async function main(): Promise<void> {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  const manifestPath = path.resolve(process.env.OMNIS_TOOL_SERVERS ?? path.join(repo, 'config/tool-servers.json'))
  const configPath = process.env.OMNIS_GATEWAY_CONFIG
  const endpoint = process.env.OMNIS_MODEL_ENDPOINT
  const helper = helperBinary()
  const override = process.env.OMNIS_MODEL_API_KEY
  if (!configPath || !endpoint || (!helper && !override)) {
    throw new Error('OMNIS_GATEWAY_CONFIG, OMNIS_MODEL_ENDPOINT and OMNIS_NATIVE_HELPER (or OMNIS_MODEL_API_KEY) must be set')
  }
  const apiKey = createApiKeySource({
    backend: createHelperKeychainBackend({ binary: helper ?? '' }),
    ...(override ? { override } : {}),
  })
  const gateway = createModelGateway({
    config: loadGatewayConfig(JSON.parse(await readFile(configPath, 'utf8'))),
    transport: createResponsesTransport({ endpoint, apiKey: () => apiKey.resolve() }),
  })
  const dataDir = path.resolve(platformDataDir())
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const ledger = openLedger(path.join(dataDir, 'ledger.sqlite'))
  const checkpoints = openCheckpointStore(path.join(dataDir, 'checkpoints.sqlite'))
  mkdirSync(path.join(dataDir, 'recipes'), { recursive: true, mode: 0o700 })
  const tasks = openTaskStore(path.join(dataDir, 'tasks.sqlite'))
  const policy = {
    roots: parseRoots(process.env.OMNIS_ROOTS),
    orgDomains: (process.env.OMNIS_ORG_DOMAINS ?? '').split(',').filter(Boolean),
    tier2Mode: process.env.OMNIS_TIER2_MODE === 'ask' ? 'ask' : 'notify',
  }
  const daemon = await startDaemon({
    socketPath: process.env.OMNIS_SOCKET ?? ipcAddress('omnisd', undefined, runtimeDir()),
    dataDir,
    diagnostics: { appVersion: process.env.OMNIS_APP_VERSION ?? '0.0.0' },
    // Without the helper there is nowhere to store a key; the method is simply not served.
    ...(helper ? { settings: { setApiKey: (key: string) => apiKey.set(key) } } : {}),
    // `credentialEnv` entries of the manifest (the browser bridge's OMNIS_BRIDGE_SECRET) are read from the OS store here, on every platform.
    ...(helper ? { launcher: { credentials: createKeychainAdapter(createHelperKeychainBackend({ binary: helper })) } } : {}),
    manifest: await loadManifest(manifestPath),
    manifestDir: path.dirname(manifestPath),
    retriever: createToolRetriever({ gateway, store: createMemoryVectorStore() }),
    runtime: { gateway, ledger, checkpoints, tasks, policy: () => policy, recipesDir: path.join(dataDir, 'recipes'), triggers: { dbPath: path.join(dataDir, 'triggers.sqlite') }, voice: {} },
  })
  let stopping = false
  const shutdown = () => {
    if (stopping) return
    stopping = true
    void daemon
      .stop()
      .finally(() => {
        tasks.close()
        checkpoints.close()
        ledger.close()
        process.exit(0)
      })
  }
  // The shell may die without stopping us (Ctrl+C on `tauri dev`); follow it out. Unset, there is nothing to follow.
  const parentPid = parsePid(process.env.OMNIS_PARENT_PID)
  if (parentPid) watchParent({ parentPid, onGone: shutdown })
  // Windows has no SIGUSR2 or SIGHUP: the shell uses the authenticated `daemon.halt` call there.
  if (process.platform !== 'win32') {
    process.on('SIGUSR2', () => {
      void daemon.killSwitch()
    })
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    if (signal === 'SIGHUP' && process.platform === 'win32') continue
    process.once(signal, shutdown)
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`omnisd failed to start: ${error instanceof Error ? error.message : 'unknown error'}\n`)
  process.exit(1)
})
