export interface ShellFixture {
  tray: { label: string; status: string }
  command: { placeholder: string }
  timeline: Array<{ id: string; title: string; state: string }>
  confirm: { title: string; tier: 0 | 1 | 2 | 3; targets: string[] }
  takeover: { reason: string; resumeLabel: string }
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
  takeover: { reason: 'CAPTCHA on the bank site', resumeLabel: 'Resume' },
}
