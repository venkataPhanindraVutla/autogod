import { createElement } from 'react'
import axe from 'axe-core'
import { App } from '../App'
import type { IpcMethodName } from '../ipc/bridge'
import { createFakeHost } from '../onboarding/fakeHost'
import type { HostSettings, PermissionsStatus } from '../onboarding/hostApi'
import { event } from './events'
import { createFakeBridge } from './fakeBridge'

/**
 * Everything the jsdom tests share. The real `App` runs on a fake daemon (the bridge) and a fake Rust host
 * (the mocked `invoke`), so what is audited and walked through is what ships.
 *
 * The calling test file must `vi.mock('@tauri-apps/api/core', ...)` with the handler from `hostRouter`.
 */

/** jsdom lacks a few browser APIs that Radix and the shell use. */
export function installDomShims(): void {
  const g = globalThis as Record<string, unknown>
  g.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false })) as typeof window.matchMedia
  }
  // axe probes canvas support; jsdom answers with a noisy warning unless told there is none.
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext
  Element.prototype.scrollIntoView ??= () => {}
  Element.prototype.hasPointerCapture ??= () => false
  Element.prototype.releasePointerCapture ??= () => {}
  Element.prototype.setPointerCapture ??= () => {}
}

type FakeHost = ReturnType<typeof createFakeHost>

/** Maps the Tauri command names to the fake host, the same way `tauriHost.ts` calls them. */
export function hostRouter(current: () => FakeHost | null) {
  return async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    const fake = current()
    if (!fake) throw new Error('no host in this test')
    switch (command) {
      case 'permissions_status':
        return fake.host.permissionsStatus()
      case 'open_privacy_pane':
        return fake.host.openPrivacyPane(args?.name as never)
      case 'settings_get':
        return fake.host.getSettings()
      case 'settings_patch':
        return fake.host.patchSettings(args?.patch as never)
      case 'pick_folder':
        return fake.host.pickFolder()
      case 'shortcut_config':
        return fake.host.shortcutConfig()
      default:
        throw new Error(`unexpected host command ${command}`)
    }
  }
}

const ledgerRecord = (seq: number) => ({
  seq,
  timestamp: `2026-10-20T12:00:0${seq}Z`,
  node: 't1/n1',
  tool: 'native.trash.empty',
  args: {},
  result_digest: 'abcdef0123456789',
  rung: 'T0',
  tier: 3,
  approver: 'user' as const,
  prev_hash: 'p',
  hash: 'h',
})

export const tierTwoConfirmation = (task_id: string) =>
  event('task.needs_confirmation', {
    task_id,
    node_id: 'n2',
    capability_id: 'native.files.move',
    tier: 2,
    targets: ['~/Downloads/a.pdf'],
    readback: 'Move a.pdf to Documents',
    voice_can_approve: true,
    taint_sources: [],
    preview: { targets: ['~/Downloads/a.pdf'], escalations: [] },
  })

export function createRig(options: { settings?: Partial<HostSettings>; status?: PermissionsStatus } = {}) {
  const host = createFakeHost({
    settings: { onboarded: true, roots: ['/Users/a/Documents'], tier2_mode: 'notify', voice_migrated: true, ...options.settings },
    ...(options.status ? { status: options.status } : {}),
  })
  const results: Partial<Record<IpcMethodName, (params: unknown) => unknown>> = {
    'task.list': () => ({ tasks: [] }),
    'ledger.verify': () => ({ ok: true, rows: 2 }),
    'ledger.page': () => ({ records: [ledgerRecord(2), ledgerRecord(1)], next_before_seq: null }),
    'diagnostics.status': () => ({ enabled: false, events: 0, bytes: 0 }),
    'settings.diagnostics': (params) => ({ enabled: (params as { enabled: boolean }).enabled, events: 0, bytes: 0 }),
    'settings.set_api_key': () => ({ stored: true }),
    'task.confirm': () => ({ task_id: 't1', state: 'running' }),
    'task.reject': () => ({ task_id: 't1', state: 'aborted' }),
    'voice.local_config': () => ({
      mode: 'voice',
      glossary: ['Omnis'],
      stt_engine: 'apple',
      native_voice: '',
      persona: { id: 'velvet', strategy: 'native', speed: 1 },
      design_prompt: 'A synthetic voice.',
      design_prompt_hash: 'abc123',
    }),
    'voice.turn': () => ({ segments: [{ text: 'Done.', register: 'persona' }] }),
    'voice.close': () => ({}),
  }
  const fake = createFakeBridge(results)
  // A voice helper that records commands, answers the voice list and accepts listen commands as the real one does;
  // tests send the listen and speak events themselves.
  fake.bridge.voiceIoSend = async (command) => {
    fake.ioSent.push(command)
    if (command.cmd === 'listen.start' || command.cmd === 'listen.stop') {
      setTimeout(() => fake.helperSays({ id: command.id, ok: true } as never), 0)
    }
    if (command.cmd === 'voices.native') {
      setTimeout(() => fake.helperSays({ id: command.id, voices: [{ id: 'v1', name: 'Samantha', language: 'en-US', quality: 'default' }] } as never), 0)
    }
  }
  const element = () => createElement(App, { bridge: fake.bridge })
  return { host, fake, element, results }
}

export type Rig = ReturnType<typeof createRig>

/** Serious and critical axe violations, plus the rest for the summary. jsdom has no layout, so colour contrast is checked separately (contrast.test.ts). */
export async function audit(root: Element): Promise<{ blocking: Array<{ id: string; impact: string; nodes: string[] }>; others: string[] }> {
  const result = await axe.run(root, { rules: { 'color-contrast': { enabled: false } }, resultTypes: ['violations'] })
  const summarize = (v: axe.Result) => ({ id: v.id, impact: String(v.impact), nodes: v.nodes.map((n) => n.html.slice(0, 160)) })
  return {
    blocking: result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map(summarize),
    others: result.violations.filter((v) => v.impact !== 'serious' && v.impact !== 'critical').map((v) => `${v.id} (${v.impact})`),
  }
}

export const settle = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}
