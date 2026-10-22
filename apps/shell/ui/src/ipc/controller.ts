import type { ShellActions, ShellView } from '../model'
import { BridgeError, type IpcBridge } from './bridge'
import { activeTask, emptyLive, reduceEvent, seedStatus, toView, type LiveState } from './liveState'

export interface ShellController {
  getView(): ShellView
  subscribe(listener: () => void): () => void
  actions: ShellActions
  /** Subscribes to events and catches up on unfinished tasks. Resolves once subscribed. */
  start(): Promise<void>
  dispose(): void
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : 'the daemon did not answer'
}

/** The host answers E_DAEMON_UNAVAILABLE while the daemon is still starting (indexing runs before it listens). */
const STARTUP_WAIT_MS = 60_000
const STARTUP_POLL_MS = 500

export function createShellController(bridge: IpcBridge, options: { startupPollMs?: number } = {}): ShellController {
  const pollMs = options.startupPollMs ?? STARTUP_POLL_MS
  let live: LiveState = emptyLive
  let notice: string | null = null
  let view = toView(live, notice)
  const listeners = new Set<() => void>()
  const offs: Array<() => void> = []
  let disposed = false

  // A failed connect never reached the daemon, so asking again is safe.
  const listOnceReady = async () => {
    const deadline = Date.now() + STARTUP_WAIT_MS
    for (;;) {
      try {
        return await bridge.call('task.list', { limit: 20 })
      } catch (error) {
        const starting = error instanceof BridgeError && error.code === 'E_DAEMON_UNAVAILABLE'
        if (!starting || disposed || Date.now() >= deadline) throw error
        await new Promise((resolve) => setTimeout(resolve, pollMs))
      }
    }
  }

  const refresh = () => {
    view = toView(live, notice)
    listeners.forEach((l) => l())
  }
  const fail = (error: unknown) => {
    notice = describe(error)
    refresh()
  }
  const run = (work: Promise<unknown>) => {
    notice = null
    return work.then(refresh, fail)
  }

  const actions: ShellActions = {
    submit(text, source = 'text') {
      const task = activeTask(live)
      if (task?.state === 'needs_input') {
        return run(bridge.call('task.answer', { task_id: task.taskId, text }))
      }
      return run(bridge.call('task.submit', { text, source }))
    },
    setApiKey(key) {
      run(bridge.call('settings.set_api_key', { key, method: 'click' }))
    },
    confirm({ taskId, nodeIds, taintIds, method }) {
      run(bridge.call('task.confirm', { task_id: taskId, node_ids: nodeIds, method, ...(taintIds.length > 0 ? { taint_ids: taintIds } : {}) }))
    },
    reject(taskId) {
      run(bridge.call('task.reject', { task_id: taskId }))
    },
    resumeHuman(taskId, nodeId) {
      run(bridge.call('task.resume_human', { task_id: taskId, node_id: nodeId }))
    },
    cancel(taskId) {
      run(bridge.call('task.cancel', { task_id: taskId }))
    },
  }

  return {
    getView: () => view,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    actions,
    async start() {
      offs.push(
        await bridge.onTaskEvent((event) => {
          live = reduceEvent(live, event)
          refresh()
        }),
      )
      try {
        const { tasks } = await listOnceReady()
        for (const summary of tasks.filter((t) => !['succeeded', 'failed', 'aborted', 'refused'].includes(t.state))) {
          live = seedStatus(live, await bridge.call('task.status', { task_id: summary.task_id }))
        }
        refresh()
      } catch (error) {
        fail(error)
      }
    },
    dispose() {
      disposed = true
      offs.splice(0).forEach((off) => off())
      listeners.clear()
    },
  }
}
