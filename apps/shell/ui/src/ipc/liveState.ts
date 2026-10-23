import type { TaskEvent } from '@omnis/harness/ipc'
import type { ConfirmItem, GraphRow, ShellView, StepView, Tier } from '../model'

const TERMINAL = new Set(['succeeded', 'failed', 'aborted', 'refused'])

type Payload<T extends TaskEvent['type']> = Extract<TaskEvent, { type: T }>['payload']

export interface Waiting {
  nodeId: string
  reason: 'otp' | 'captcha' | 'hardware_key' | 'login' | 'other'
  detail: string
}

export interface LiveTask {
  taskId: string
  excerpt: string
  state: string
  question: string | null
  /** The answer the daemon composed when the task finished (T-031). Shown as plain text. */
  reply: string | null
  plan: GraphRow[]
  pending: ConfirmItem[]
  waiting: Waiting[]
  steps: StepView[]
}

export interface LiveState {
  order: string[]
  tasks: Record<string, LiveTask>
}

export const emptyLive: LiveState = { order: [], tasks: {} }

/** A snapshot from `task.status`, used to catch up after a reload. */
export interface StatusSeed {
  task_id: string
  state: string
  text_excerpt: string
  question: string | null
  reason: string | null
  confirmations: Array<{
    node_id: string
    capability_id: string
    tier: number
    targets: string[]
    readback: string
    taint_sources: Array<{ id: string; source: string; label: string }>
  }>
  waiting: Array<{ node_id: string; reason: Waiting['reason']; detail: string }>
}

const tier = (value: number): Tier => Math.min(3, Math.max(0, Math.trunc(value))) as Tier

function blank(taskId: string): LiveTask {
  return { taskId, excerpt: '', state: 'planning', question: null, reply: null, plan: [], pending: [], waiting: [], steps: [] }
}

function upsert(steps: StepView[], step: StepView): StepView[] {
  return steps.some((s) => s.id === step.id) ? steps.map((s) => (s.id === step.id ? step : s)) : [...steps, step]
}

/** Finished tasks kept for the session; unfinished ones are never dropped. */
const KEEP_FINISHED = 50

function put(state: LiveState, task: LiveTask): LiveState {
  let order = state.order.includes(task.taskId) ? state.order : [...state.order, task.taskId]
  const tasks = { ...state.tasks, [task.taskId]: task }
  const finished = order.filter((id) => TERMINAL.has(tasks[id]?.state ?? ''))
  if (finished.length > KEEP_FINISHED) {
    const drop = new Set(finished.slice(0, finished.length - KEEP_FINISHED))
    order = order.filter((id) => !drop.has(id))
    for (const id of drop) delete tasks[id]
  }
  return { order, tasks }
}

function settle(task: LiveTask, state: string): LiveTask {
  return { ...task, state, pending: [], waiting: [], question: null }
}

export function seedStatus(live: LiveState, status: StatusSeed): LiveState {
  if (live.tasks[status.task_id]) return live
  const task: LiveTask = {
    ...blank(status.task_id),
    excerpt: status.text_excerpt,
    state: status.state,
    question: status.question,
    pending: status.confirmations.map((c) => ({
      nodeId: c.node_id,
      capabilityId: c.capability_id,
      tier: tier(c.tier),
      targets: c.targets,
      readback: c.readback,
      taintSources: c.taint_sources,
      escalations: [],
    })),
    waiting: status.waiting.map((w) => ({ nodeId: w.node_id, reason: w.reason, detail: w.detail })),
    steps: [{ id: 'task', title: status.text_excerpt || 'Task', state: status.state }],
  }
  return put(live, task)
}

export function reduceEvent(live: LiveState, event: TaskEvent): LiveState {
  const taskId = event.payload.task_id
  let task = live.tasks[taskId] ?? blank(taskId)
  switch (event.type) {
    case 'task.created': {
      const p: Payload<'task.created'> = event.payload
      task = { ...task, excerpt: p.text_excerpt, steps: upsert(task.steps, { id: 'task', title: p.text_excerpt || 'Task', state: 'planning' }) }
      break
    }
    case 'task.needs_input': {
      const p: Payload<'task.needs_input'> = event.payload
      task = { ...task, state: 'needs_input', question: p.question, steps: upsert(task.steps, { id: 'input', title: p.question, state: 'blocked' }) }
      break
    }
    case 'task.plan': {
      const p: Payload<'task.plan'> = event.payload
      const plan: GraphRow[] = p.nodes.map((n) => ({
        nodeId: n.node_id,
        capabilityId: n.capability_id,
        tier: tier(n.tier),
        targets: n.targets,
        confirmation: n.confirmation,
      }))
      task = { ...task, state: 'running', question: null, plan, steps: upsert(task.steps, { id: 'plan', title: `Plan: ${plan.length} step${plan.length === 1 ? '' : 's'}`, state: 'done' }) }
      break
    }
    case 'task.needs_confirmation': {
      const p: Payload<'task.needs_confirmation'> = event.payload
      const item: ConfirmItem = {
        nodeId: p.node_id,
        capabilityId: p.capability_id,
        tier: tier(p.tier),
        targets: p.preview.targets.length > 0 ? p.preview.targets : p.targets,
        readback: p.readback,
        taintSources: p.taint_sources,
        escalations: p.preview.escalations,
      }
      task = {
        ...task,
        state: 'needs_confirmation',
        pending: [...task.pending.filter((i) => i.nodeId !== item.nodeId), item],
        steps: upsert(task.steps, { id: `node:${item.nodeId}`, title: item.capabilityId, state: 'blocked' }),
      }
      break
    }
    case 'task.node_started': {
      const p: Payload<'task.node_started'> = event.payload
      task = {
        ...task,
        state: 'running',
        pending: task.pending.filter((i) => i.nodeId !== p.node_id),
        waiting: task.waiting.filter((w) => w.nodeId !== p.node_id),
        steps: upsert(task.steps, { id: `node:${p.node_id}`, title: p.capability_id, state: 'running' }),
      }
      break
    }
    case 'task.node_finished': {
      const p: Payload<'task.node_finished'> = event.payload
      task = {
        ...task,
        pending: task.pending.filter((i) => i.nodeId !== p.node_id),
        waiting: task.waiting.filter((w) => w.nodeId !== p.node_id),
        steps: upsert(task.steps, { id: `node:${p.node_id}`, title: p.capability_id, state: p.status === 'succeeded' ? 'done' : 'failed' }),
      }
      break
    }
    case 'task.needs_human': {
      const p: Payload<'task.needs_human'> = event.payload
      task = {
        ...task,
        state: 'waiting_human',
        waiting: [...task.waiting.filter((w) => w.nodeId !== p.node_id), { nodeId: p.node_id, reason: p.reason, detail: p.detail }],
        steps: upsert(task.steps, { id: `human:${p.node_id}`, title: p.detail || 'Needs you', state: 'blocked' }),
      }
      break
    }
    case 'task.finished': {
      const p: Payload<'task.finished'> = event.payload
      const reply = p.reply ?? null
      task = { ...settle(task, 'succeeded'), reply, steps: upsert(task.steps, { id: 'end', title: 'Finished', state: 'done', ...(reply ? { detail: reply } : {}) }) }
      break
    }
    case 'task.failed': {
      const p: Payload<'task.failed'> = event.payload
      task = { ...settle(task, 'failed'), steps: upsert(task.steps, { id: 'end', title: p.reason, state: 'failed' }) }
      break
    }
    case 'task.aborted': {
      const p: Payload<'task.aborted'> = event.payload
      task = { ...settle(task, 'aborted'), steps: upsert(task.steps, { id: 'end', title: `Stopped: ${p.reason.replace('_', ' ')}`, state: 'failed' }) }
      break
    }
    case 'task.refused': {
      const p: Payload<'task.refused'> = event.payload
      task = { ...settle(task, 'refused'), steps: upsert(task.steps, { id: 'end', title: p.reason, state: 'failed' }) }
      break
    }
  }
  return put(live, task)
}

/** The task the panels follow: the newest unfinished one, else the newest. */
export function activeTask(live: LiveState): LiveTask | null {
  for (let i = live.order.length - 1; i >= 0; i -= 1) {
    const task = live.tasks[live.order[i] as string]
    if (task && !TERMINAL.has(task.state)) return task
  }
  const last = live.order[live.order.length - 1]
  return last ? (live.tasks[last] ?? null) : null
}

/**
 * The oldest task that is waiting on the user. A confirmation or takeover must stay visible when the user
 * starts something else; otherwise the waiting task sits blocked with nothing on screen.
 */
function firstWaiting(live: LiveState, has: (task: LiveTask) => boolean): LiveTask | null {
  for (const id of live.order) {
    const task = live.tasks[id]
    if (task && !TERMINAL.has(task.state) && has(task)) return task
  }
  return null
}

export function toView(live: LiveState, notice: string | null = null): ShellView {
  const task = activeTask(live)
  const confirming = firstWaiting(live, (t) => t.pending.length > 0)
  const blocked = firstWaiting(live, (t) => t.waiting.length > 0)
  const waiting = blocked?.waiting[0]
  return {
    tray: { label: 'Omnis', status: task ? task.state.replace('_', ' ') : 'idle' },
    command: {
      placeholder: 'Ask Omnis',
      question: task?.state === 'needs_input' ? task.question : null,
      steerTaskId: task && !TERMINAL.has(task.state) && task.state !== 'needs_input' ? task.taskId : null,
    },
    timeline: task?.steps ?? [],
    confirm: confirming
      ? {
          taskId: confirming.taskId,
          title: `Confirm ${confirming.pending.length} step${confirming.pending.length === 1 ? '' : 's'}`,
          tier: Math.max(...confirming.pending.map((i) => i.tier)) as Tier,
          graph: confirming.plan,
          items: confirming.pending,
        }
      : null,
    takeover:
      blocked && waiting
        ? { taskId: blocked.taskId, nodeId: waiting.nodeId, reason: waiting.reason, detail: waiting.detail, resumeLabel: 'Resume', cancelLabel: 'Cancel' }
        : null,
    notice,
  }
}
