import { createLogger, type Logger } from '@omnis/shared'
import type { ToolInvoker } from '../executor/index.js'
import { startOmnisd, type Omnisd } from '../ipc/index.js'
import type { ModelGateway } from '../gateway/index.js'
import { createVoiceService, type VoiceService, type VoiceServiceOptions } from '../voice/index.js'
import type { Ledger } from '../ledger/index.js'
import type { CheckpointStore } from '../executor/index.js'
import { createRecipes } from '../recipes/index.js'
import { createScheduler, createTriggerHandlers, type Scheduler, type SchedulerOptions } from '../scheduler/index.js'
import { createTaskHandlers, createTaskRuntime, type TaskRuntime, type TaskRuntimeOptions } from '../runtime/index.js'
import { createSettingsHandlers } from './settings-handlers.js'
import { createDiagnosticsHandlers, createLedgerHandlers } from './audit-handlers.js'
import { createDiagnostics, type Diagnostics, type DiagnosticsOptions } from '../diagnostics/index.js'
import { createLauncherInvoker, withAvailability } from '../launcher/availability.js'
import { startLauncher, type Launcher, type LauncherOptions } from '../launcher/launcher.js'
import type { ToolServerManifest } from '../launcher/manifest.js'
import type { ToolRetriever } from '../retriever/index.js'

function policyRoots(policy: (() => unknown) | undefined): string[] {
  const roots = (policy?.() as { roots?: unknown } | undefined)?.roots
  return Array.isArray(roots) ? roots.filter((root): root is string => typeof root === 'string') : []
}

export interface DaemonOptions {
  /** `settings.set_api_key`. The daemon serves it with or without a runtime. */
  settings?: { setApiKey(key: string): Promise<void> }
  socketPath: string
  /** T-503. Where `ledger.export` and `diagnostics.export` write (under `<dataDir>/exports`). Without it the ledger methods are not served. */
  dataDir?: string
  /** T-503 opt-in diagnostics. Off until `settings.diagnostics` turns them on. Needs `dataDir`. */
  diagnostics?: Pick<DiagnosticsOptions, 'appVersion' | 'now' | 'maxAgeMs' | 'maxBytes'>
  manifest: ToolServerManifest
  manifestDir: string
  /** The raw retriever. The daemon hands back a view that hides capabilities of down servers. */
  retriever: ToolRetriever
  /** Test and packaging overrides for the launcher (runtime dir, pgid check, backoff). */
  launcher?: Partial<Omit<LauncherOptions, 'manifest' | 'manifestDir' | 'index'>>
  /**
   * The task API. Without it the daemon answers only `ping` and `subscribe`.
   * The caller owns (and closes) the ledger and the stores; `invoker` is for tests and
   * sits behind the launcher's availability check, so a down server still refuses.
   */
  runtime?: {
    gateway: ModelGateway
    ledger: Ledger
    checkpoints: CheckpointStore
    tasks: TaskRuntimeOptions['tasks']
    policy?: TaskRuntimeOptions['policy']
    recipes?: TaskRuntimeOptions['recipes']
    /** When set (and `recipes` is not), the daemon creates T-303 recipes there over the launcher's live contracts. */
    recipesDir?: string
    agents?: TaskRuntimeOptions['agents']
    invoker?: ToolInvoker
    now?: TaskRuntimeOptions['now']
    backoffMs?: number
    cancelGraceMs?: number
    /** T-301. Present means `voice.session` and `voice.tool_call` are served and task events are narrated. */
    voice?: Pick<VoiceServiceOptions, 'glossary' | 'availableVoices' | 'catalog'>
    /**
     * T-304 proactive triggers. Needs the runtime; absent means no `trigger.*` methods and no
     * timers. `roots` default to the policy context's roots.
     */
    triggers?: { dbPath: string } & Partial<Pick<SchedulerOptions, 'roots' | 'now' | 'timers' | 'watch' | 'cancelWindowMs' | 'tickMs'>>
  }
  log?: Logger
}

export interface Daemon {
  omnisd: Omnisd
  launcher: Launcher
  /** Retriever whose results skip capabilities of down tool servers. */
  retriever: ToolRetriever
  /** Executor invoker over the launcher; refuses calls to down servers. */
  invoker: ToolInvoker
  /** Present when `options.diagnostics` and `options.dataDir` were given. */
  diagnostics?: Diagnostics
  /** Present when `options.runtime` was given. */
  runtime?: TaskRuntime
  /** Present when `options.runtime.triggers` was given. */
  scheduler?: Scheduler
  /** The watchdog's abort reaching the daemon: aborts every unfinished task. Returns how many. */
  killSwitch(): Promise<number>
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
  const invoker = createLauncherInvoker(launcher, options.runtime?.invoker)
  const retriever = withAvailability(options.retriever, launcher)
  let omnisd: Omnisd | undefined
  const diagnostics = options.diagnostics && options.dataDir ? createDiagnostics({ ...options.diagnostics, dataDir: options.dataDir }) : undefined
  let voice: VoiceService | undefined
  const rt = options.runtime
  const ownRecipes = rt && !rt.recipes && rt.recipesDir ? createRecipes({ dir: rt.recipesDir, gateway: rt.gateway, listCapabilities: () => launcher.contracts(), log }) : undefined
  const runtime = rt
    ? createTaskRuntime({
        gateway: rt.gateway,
        retriever,
        invoker,
        ledger: rt.ledger,
        checkpoints: rt.checkpoints,
        tasks: rt.tasks,
        policy: rt.policy,
        recipes: rt.recipes ?? ownRecipes,
        agents: rt.agents,
        now: rt.now,
        backoffMs: rt.backoffMs,
        cancelGraceMs: rt.cancelGraceMs,
        log,
        emit: (event) => {
          omnisd?.emit(event)
          voice?.handleEvent(event)
          diagnostics?.observe(event)
        },
      })
    : undefined
  if (rt?.voice && runtime) {
    voice = createVoiceService({ ...rt.voice, gateway: rt.gateway, runtime, emit: (event) => omnisd?.emit(event) })
  }
  const tr = rt?.triggers
  const scheduler =
    runtime && tr
      ? createScheduler({
          ...tr,
          submit: (params, submitOptions) => runtime.submit(params, submitOptions),
          invoker,
          emit: (event) => omnisd?.emit(event),
          roots: tr.roots ?? (() => policyRoots(rt?.policy)),
          log,
        })
      : undefined
  try {
    omnisd = await startOmnisd({
      socketPath: options.socketPath,
      // `daemon.halt` (authenticated IPC) is the kill switch where SIGUSR2 does not exist.
      halt: () => (runtime ? runtime.killSwitch() : 0),
      methods: {
        ...(runtime ? { ...createTaskHandlers(runtime), ...(scheduler ? createTriggerHandlers(scheduler) : {}), ...voice?.handlers } : {}),
        ...(options.settings ? createSettingsHandlers(options.settings) : {}),
        ...(rt && options.dataDir ? createLedgerHandlers({ ledger: rt.ledger, dataDir: options.dataDir, ...(options.diagnostics?.now ? { now: options.diagnostics.now } : {}) }) : {}),
        ...(diagnostics ? createDiagnosticsHandlers(diagnostics) : {}),
      },
    })
  } catch (error) {
    scheduler?.stop()
    await launcher.stop()
    throw error
  }
  // After the socket is up, so a resumed task's events have a listener.
  runtime?.recover()
  await scheduler?.start()
  let stopped: Promise<void> | undefined
  const started: Omnisd = omnisd
  return {
    omnisd: started,
    launcher,
    retriever,
    invoker,
    ...(diagnostics ? { diagnostics } : {}),
    ...(runtime ? { runtime } : {}),
    ...(scheduler ? { scheduler } : {}),
    async killSwitch() {
      return runtime ? runtime.killSwitch() : 0
    },
    stop() {
      // Idempotent: a signal and a normal shutdown can both arrive.
      stopped ??= (async () => {
        scheduler?.stop()
        await runtime?.stop()
        await omnisd?.stop()
        ownRecipes?.close()
        await launcher.stop()
        log.info('daemon.stopped')
      })()
      return stopped
    },
  }
}
