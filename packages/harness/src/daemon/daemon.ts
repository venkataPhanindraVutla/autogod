import { createLogger, type Logger } from '@omnis/shared'
import type { ToolInvoker } from '../executor/index.js'
import { startOmnisd, type Omnisd } from '../ipc/index.js'
import { createLauncherInvoker, withAvailability } from '../launcher/availability.js'
import { startLauncher, type Launcher, type LauncherOptions } from '../launcher/launcher.js'
import type { ToolServerManifest } from '../launcher/manifest.js'
import type { ToolRetriever } from '../retriever/index.js'

export interface DaemonOptions {
  socketPath: string
  manifest: ToolServerManifest
  manifestDir: string
  /** The raw retriever. The daemon hands back a view that hides capabilities of down servers. */
  retriever: ToolRetriever
  /** Test and packaging overrides for the launcher (runtime dir, pgid check, backoff). */
  launcher?: Partial<Omit<LauncherOptions, 'manifest' | 'manifestDir' | 'index'>>
  log?: Logger
}

export interface Daemon {
  omnisd: Omnisd
  launcher: Launcher
  /** Retriever whose results skip capabilities of down tool servers. */
  retriever: ToolRetriever
  /** Executor invoker over the launcher; refuses calls to down servers. */
  invoker: ToolInvoker
  stop(): Promise<void>
}

/**
 * omnisd's start path. The launcher goes first so a bad manifest, a duplicate
 * capability or a missing watchdog fails the start before a socket exists, and
 * a failed socket bind stops the children that were already started.
 */
export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const log = options.log ?? createLogger()
  const launcher = await startLauncher({
    ...options.launcher,
    manifest: options.manifest,
    manifestDir: options.manifestDir,
    index: options.retriever,
    log,
  })
  let omnisd: Omnisd
  try {
    omnisd = await startOmnisd({ socketPath: options.socketPath })
  } catch (error) {
    await launcher.stop()
    throw error
  }
  let stopped: Promise<void> | undefined
  return {
    omnisd,
    launcher,
    retriever: withAvailability(options.retriever, launcher),
    invoker: createLauncherInvoker(launcher),
    stop() {
      // Idempotent: a signal and a normal shutdown can both arrive.
      stopped ??= (async () => {
        await omnisd.stop()
        await launcher.stop()
        log.info('daemon.stopped')
      })()
      return stopped
    },
  }
}
