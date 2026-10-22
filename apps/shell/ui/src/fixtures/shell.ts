import type { ShellView, TakeoverView } from '../model'

/** Fixture and view share one shape, so the panels cannot tell mock data from live data. */
export type ShellFixture = ShellView
export type TakeoverEvent = TakeoverView

export type TakeoverMessage =
  | { type: 'takeover.resume'; taskId: string; nodeId: string }
  | { type: 'takeover.cancel'; taskId: string; nodeId: string }

export const shellFixture: ShellFixture = {
  tray: { label: 'Omnis', status: 'idle' },
  command: { placeholder: 'Ask Omnis' },
  timeline: [
    { id: 'step-1', title: 'Read brightness', state: 'done' },
    { id: 'step-2', title: 'Wait for confirmation', state: 'blocked' },
  ],
  confirm: {
    taskId: 'task-1',
    title: 'Empty Trash',
    tier: 3,
    graph: [{ nodeId: 'n1', capabilityId: 'native.trash.empty', tier: 3, targets: ['~/Downloads/old', '~/Library/Caches/demo'], confirmation: 'confirm' }],
    items: [
      {
        nodeId: 'n1',
        capabilityId: 'native.trash.empty',
        tier: 3,
        targets: ['~/Downloads/old', '~/Library/Caches/demo'],
        readback: 'Empty the Trash, 2 items',
        taintSources: [],
        escalations: [],
      },
    ],
  },
  takeover: {
    taskId: 'task-1',
    nodeId: 'login',
    reason: 'captcha',
    detail: 'CAPTCHA on the bank site',
    resumeLabel: 'Resume',
    cancelLabel: 'Cancel',
  },
}
