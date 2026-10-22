import { TaskEventSchema, type TaskEvent } from '@omnis/harness/ipc'

const at = '2026-01-01T00:00:00.000Z'

/** Builds an event and validates it against the daemon's schema, so fakes cannot drift from the contract. */
export function event(type: TaskEvent['type'], payload: Record<string, unknown>): TaskEvent {
  return TaskEventSchema.parse({ type, payload: { at, ...payload } })
}

export const created = (task_id: string, text_excerpt = 'Empty the Trash') => event('task.created', { task_id, source: 'text', text_excerpt })

export const plan = (task_id: string) =>
  event('task.plan', {
    task_id,
    source: 'planner',
    path: 'direct',
    nodes: [
      { node_id: 'n1', capability_id: 'native.display.get_brightness', tier: 0, base_tier: 0, depends_on: [], escalations: [], targets: [], confirmation: 'auto', voice_can_approve: true, readback: '' },
      { node_id: 'n2', capability_id: 'native.trash.empty', tier: 3, base_tier: 3, depends_on: ['n1'], escalations: [], targets: ['~/.Trash/a', '~/.Trash/b'], confirmation: 'confirm', voice_can_approve: false, readback: 'Empty the Trash, 2 items' },
    ],
    notifications: [],
    confirmations: ['n2'],
  })

export const needsConfirmation = (task_id: string, taint = false) =>
  event('task.needs_confirmation', {
    task_id,
    node_id: 'n2',
    capability_id: 'native.trash.empty',
    tier: 3,
    targets: ['~/.Trash/a', '~/.Trash/b'],
    readback: 'Empty the Trash, 2 items',
    voice_can_approve: false,
    taint_sources: taint ? [{ id: 'taint-1', source: 'email', label: 'Email from a@x.com' }] : [],
    preview: { targets: ['~/.Trash/a', '~/.Trash/b'], escalations: ['glob'] },
  })

export const needsHuman = (task_id: string) => event('task.needs_human', { task_id, node_id: 'login', reason: 'captcha', detail: 'CAPTCHA on the bank site' })
export const nodeStarted = (task_id: string, node_id = 'n2') => event('task.node_started', { task_id, node_id, capability_id: 'native.trash.empty', tier: 3 })
export const nodeFinished = (task_id: string, node_id = 'n2') =>
  event('task.node_finished', { task_id, node_id, capability_id: 'native.trash.empty', status: 'succeeded', tier: 3, rung: 'T0', undo_handle: null, summary: null })
export const finished = (task_id: string, reply?: string) =>
  event('task.finished', { task_id, nodes: [{ node_id: 'n2', status: 'succeeded', undo_handle: null }], ...(reply === undefined ? {} : { reply }) })
