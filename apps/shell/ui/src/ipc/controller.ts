import type { ShellActions, ShellView } from '../model'
import type { IpcBridge } from './bridge'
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

export function createShellController(bridge: IpcBridge): ShellController {
  let live: LiveState = emptyLive
  let notice: string | null = null
  let view = toView(live, notice)
  const listeners = new Set<() => void>()
  const offs: Array<() => void> = []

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
    steer(taskId, text) {
      run(bridge.call('task.steer', { task_id: taskId, text }))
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
        const { tasks } = await bridge.call('task.list', { limit: 20 })
        for (const summary of tasks.filter((t) => !['succeeded', 'failed', 'aborted', 'refused'].includes(t.state))) {
          live = seedStatus(live, await bridge.call('task.status', { task_id: summary.task_id }))
        }
        refresh()
      } catch (error) {
        fail(error)
      }
    },
    dispose() {
      offs.splice(0).forEach((off) => off())
      listeners.clear()
    },
  }
}
