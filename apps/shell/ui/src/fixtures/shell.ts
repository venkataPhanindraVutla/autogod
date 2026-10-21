export interface ShellFixture {
  tray: { label: string; status: string }
  command: { placeholder: string }
  timeline: Array<{ id: string; title: string; state: string }>
  confirm: { title: string; tier: 0 | 1 | 2 | 3; targets: string[] }
  takeover: TakeoverEvent
}

/** Mirrors the executor's HumanWaitEvent. The UI never imports the harness; real IPC is T-305. */
export interface TakeoverEvent {
  taskId: string
  nodeId: string
  reason: 'otp' | 'captcha' | 'hardware_key' | 'login' | 'other'
  detail: string
  resumeLabel: string
  cancelLabel: string
}

export type TakeoverMessage =
  | { type: 'takeover.resume'; taskId: string; nodeId: string }
  | { type: 'takeover.cancel'; taskId: string; nodeId: string }

/** Mock IPC: records what the panel sends. T-305 replaces it. */
export function createMockIpc(): { sent: TakeoverMessage[]; send(message: TakeoverMessage): void } {
  const sent: TakeoverMessage[] = []
  return { sent, send: (message) => void sent.push(message) }
}

export const shellFixture: ShellFixture = {
  tray: { label: 'Omnis', status: 'idle' },
  command: { placeholder: 'Ask Omnis' },
  timeline: [
    { id: 'step-1', title: 'Read brightness', state: 'done' },
    { id: 'step-2', title: 'Wait for confirmation', state: 'blocked' },
  ],
  confirm: {
    title: 'Empty Trash',
    tier: 3,
    targets: ['~/Downloads/old', '~/Library/Caches/demo'],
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
