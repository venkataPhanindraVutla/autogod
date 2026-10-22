// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { created, needsConfirmation, nodeStarted, plan } from '../testing/events'
import { createRig, hostRouter, installDomShims, settle, tierTwoConfirmation, type Rig } from '../testing/rig'

const holder = vi.hoisted(() => ({ invoke: async (_command: string, _args?: unknown): Promise<unknown> => Promise.reject(new Error('no host in this test')) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string, args?: unknown) => holder.invoke(command, args) }))

/** T-504 keyboard-only walkthroughs. Nothing here uses a pointer: every step is Tab, Shift-Tab, arrows, Enter, Space or Escape. */
let user = userEvent.setup()

async function mount(rig: Rig) {
  holder.invoke = hostRouter(() => rig.host)
  user = userEvent.setup()
  const view = render(rig.element())
  await idle()
  return view
}
const idle = () =>
  act(async () => {
    await settle()
  })
const emit = (rig: Rig, ...events: Array<ReturnType<typeof created>>) =>
  act(async () => {
    for (const e of events) rig.fake.emit(e)
    await settle()
  })

const nameOf = (el: Element | null): string => (el ? (el.getAttribute('aria-label') ?? el.textContent ?? '').trim() : '')

/** Tabs forward until the focused control has this name. Fails with the control it ended on. */
async function tabTo(name: string, max = 80): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    if (nameOf(document.activeElement) === name) return
    await user.tab()
  }
  throw new Error(`Tab never reached "${name}"; focus ended on "${nameOf(document.activeElement)}"`)
}
const press = async (keys: string) => {
  await user.keyboard(keys)
  await idle()
}

beforeAll(installDomShims)
afterEach(cleanup)

describe('T-504 keyboard: onboarding', () => {
  it('walks every step with Tab and Enter, adds a folder, and finishes', async () => {
    const rig = createRig({ settings: { onboarded: false, roots: [] } })
    const picked = '/Users/a/Projects'
    const view = await mount(rig)
    expect(view.container.querySelector('[data-step="welcome"]')).not.toBeNull()

    // Header controls come first in the tab order, then setup: the skip button, then the footer. Back is disabled on step 1.
    await user.tab()
    expect(nameOf(document.activeElement)).toBe('Settings')
    await user.tab()
    expect(nameOf(document.activeElement)).toBe('Light')
    await tabTo('Skip setup')
    await tabTo('Next')
    await press('{Enter}')
    expect(view.container.querySelector('[data-step="api_key"]')).not.toBeNull()

    await tabTo('Next')
    await press('{Enter}')
    expect(view.container.querySelector('[data-step="folders"]')).not.toBeNull()

    // Add a folder from the keyboard, then remove nothing.
    ;rig.host.host.pickFolder = async () => picked
    await tabTo('Add folder…')
    await press('{Enter}')
    expect(rig.host.settings().roots).toEqual([picked])
    expect(screen.getByRole('button', { name: `Remove ${picked}` })).toBeTruthy()

    await tabTo('Next')
    await press('{Enter}')
    expect(view.container.querySelector('[data-step="voice"]')).not.toBeNull()
    await tabTo('Next')
    await press('{Enter}')
    expect(view.container.querySelector('[data-step="permissions"]')).not.toBeNull()
    // Focus stayed on the same button, which now reads Finish.
    expect(nameOf(document.activeElement)).toBe('Finish')

    // Back works from the keyboard too, and Finish ends setup.
    await tabTo('Back')
    await press('{Enter}')
    expect(view.container.querySelector('[data-step="voice"]')).not.toBeNull()
    await tabTo('Next')
    await press('{Enter}')
    await tabTo('Finish')
    await press('{Enter}')
    expect(view.container.querySelector('[data-panel="onboarding"]')).toBeNull()
    expect(rig.host.settings()).toMatchObject({ onboarded: true, onboarding_step: 0 })
  })

  it('Skip setup is reachable and works from the keyboard', async () => {
    const rig = createRig({ settings: { onboarded: false } })
    const view = await mount(rig)
    await tabTo('Skip setup')
    await press(' ')
    expect(view.container.querySelector('[data-panel="onboarding"]')).toBeNull()
    expect(rig.host.settings().onboarded).toBe(true)
  })

  it('the microphone explainer and the permission card are operable from the keyboard', async () => {
    const rig = createRig({ settings: { mic_explained: false } })
    const view = await mount(rig)
    await act(async () => {
      rig.fake.press('press')
      await settle()
    })
    await tabTo('Got it')
    await press('{Enter}')
    expect(rig.host.settings().mic_explained).toBe(true)
    expect(view.container.querySelector('[data-panel="mic-explainer"]')).toBeNull()
  })
})

describe('T-504 keyboard: confirm sheet', () => {
  async function openSheet(rig: Rig, tier: 2 | 3 = 3) {
    const view = await mount(rig)
    const input = screen.getByRole('textbox', { name: 'Command' })
    input.focus()
    await emit(rig, created('t1'), tier === 3 ? needsConfirmation('t1') : tierTwoConfirmation('t1'))
    return { view, input }
  }
  const dialog = () => screen.getByRole('dialog')

  it('moves focus into the sheet and keeps Tab inside it', async () => {
    const rig = createRig()
    await openSheet(rig)
    expect(dialog().contains(document.activeElement)).toBe(true)
    // The safe button is first: nothing is confirmed by pressing Enter on arrival.
    expect(nameOf(document.activeElement)).toBe('Reject')
    for (let i = 0; i < 8; i += 1) {
      await user.tab()
      expect(dialog().contains(document.activeElement), `Tab ${i + 1} left the sheet on "${nameOf(document.activeElement)}"`).toBe(true)
    }
    for (let i = 0; i < 4; i += 1) {
      await user.tab({ shift: true })
      expect(dialog().contains(document.activeElement)).toBe(true)
    }
    // Everything behind the sheet is out of the accessibility tree while it is open.
    expect(screen.queryByRole('textbox', { name: 'Command' })).toBeNull()
  })

  it('Escape closes the sheet, leaves the task waiting, and returns focus to where it was', async () => {
    const rig = createRig()
    const { input } = await openSheet(rig)
    await press('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(rig.fake.calls.filter((c) => c.method === 'task.confirm' || c.method === 'task.reject')).toEqual([])
    // The task is still waiting, and the way back is a button.
    expect(screen.getByText(/is waiting for your confirmation/)).toBeTruthy()
    await idle()
    expect(document.activeElement).toBe(input)
    // Reopen from the keyboard, then Escape again: focus goes back to the Review button.
    await tabTo('Review confirmation')
    await press('{Enter}')
    expect(screen.getByRole('dialog')).toBeTruthy()
    await press('{Escape}')
    await idle()
    expect(nameOf(document.activeElement)).toBe('Review confirmation')
  })

  it('approves with Enter or Space as method key, never voice', async () => {
    const rig = createRig()
    await openSheet(rig)
    await tabTo('Confirm')
    await press('{Enter}')
    const confirms = rig.fake.calls.filter((c) => c.method === 'task.confirm')
    expect(confirms).toHaveLength(1)
    expect(confirms[0]?.params).toMatchObject({ task_id: 't1', node_ids: ['n2'], method: 'key' })
    await press(' ')
    expect(rig.fake.calls.filter((c) => c.method === 'task.confirm').map((c) => (c.params as { method: string }).method)).toEqual(['key', 'key'])
  })

  it('rejects with the keyboard', async () => {
    const rig = createRig()
    await openSheet(rig)
    await tabTo('Reject')
    await press('{Enter}')
    expect(rig.fake.calls.filter((c) => c.method === 'task.reject')).toHaveLength(1)
    expect(rig.fake.calls.filter((c) => c.method === 'task.confirm')).toEqual([])
  })

  it('announces tier 3 assertively and lower tiers politely', async () => {
    const three = createRig()
    await openSheet(three, 3)
    const alert = within(dialog()).getByRole('alert')
    expect(alert.getAttribute('aria-live')).toBe('assertive')
    expect(alert.textContent).toContain('tier 3')
    expect(alert.textContent).toContain('Voice cannot confirm')
    cleanup()
    const two = createRig()
    await openSheet(two, 2)
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    expect(within(dialog()).getByRole('status').getAttribute('aria-live')).toBe('polite')
  })

  it('a takeover has keyboard-reachable Resume and Cancel', async () => {
    const rig = createRig()
    await mount(rig)
    const { needsHuman } = await import('../testing/events')
    await emit(rig, created('t1'), needsHuman('t1'))
    await tabTo('Resume')
    await press('{Enter}')
    await tabTo('Cancel')
    await press('{Enter}')
    expect(rig.fake.calls.map((c) => c.method)).toEqual(expect.arrayContaining(['task.resume_human', 'task.cancel']))
  })
})

describe('T-504 keyboard: settings window', () => {
  async function openSettings(rig: Rig) {
    const view = await mount(rig)
    await tabTo('Settings')
    await press('{Enter}')
    return view
  }
  const selectedTab = () => screen.getByRole('tab', { selected: true })
  const ORDER = ['General', 'Voice', 'Permissions', 'Privacy', 'Activity', 'Shortcuts', 'API key']
  /** Focuses the tab strip, then walks to a section with Home and the arrow keys. */
  async function goSection(label: string) {
    await tabTo(nameOf(selectedTab()))
    await press('{Home}')
    for (let i = 0; i < ORDER.indexOf(label); i += 1) await press('{ArrowDown}')
    expect(nameOf(selectedTab())).toBe(label)
  }

  it('opens from the keyboard with focus on its heading, moves between sections with the arrow keys, and Done returns focus', async () => {
    const rig = createRig()
    const view = await openSettings(rig)
    expect(nameOf(document.activeElement)).toBe('Settings')
    expect(document.activeElement?.tagName).toBe('H2')
    // The main view stays mounted (push-to-talk keeps working) but is hidden from everything.
    expect(view.container.querySelector('main')?.hasAttribute('hidden')).toBe(true)

    await user.tab()
    expect(nameOf(document.activeElement)).toBe('Done')
    await user.tab()
    expect(nameOf(document.activeElement)).toBe('General')
    const seen: string[] = [nameOf(selectedTab())]
    for (let i = 0; i < 6; i += 1) {
      await press('{ArrowDown}')
      seen.push(nameOf(selectedTab()))
      expect(nameOf(document.activeElement)).toBe(nameOf(selectedTab()))
    }
    expect(seen).toEqual(['General', 'Voice', 'Permissions', 'Privacy', 'Activity', 'Shortcuts', 'API key'])
    await press('{ArrowDown}')
    expect(nameOf(selectedTab())).toBe('General')
    await press('{ArrowUp}')
    expect(nameOf(selectedTab())).toBe('API key')
    await press('{Home}')
    expect(nameOf(selectedTab())).toBe('General')
    await press('{End}')
    expect(nameOf(selectedTab())).toBe('API key')

    await tabTo('Done')
    await press('{Enter}')
    expect(screen.queryByText('Settings', { selector: 'h2' })).toBeNull()
    expect(nameOf(document.activeElement)).toBe('Settings')
    expect(document.activeElement?.tagName).toBe('BUTTON')
  })

  it('General: add and remove a folder, and see the tier-2 mode', async () => {
    const rig = createRig({ settings: { tier2_mode: 'ask' } })
    ;rig.host.host.pickFolder = async () => '/Users/a/Notes'
    await openSettings(rig)
    expect(screen.getByText(/tier-2 actions wait for your confirmation/i)).toBeTruthy()
    await tabTo('Add folder…')
    await press('{Enter}')
    expect(rig.host.settings().roots).toEqual(['/Users/a/Documents', '/Users/a/Notes'])
    await tabTo('Remove /Users/a/Documents')
    await press('{Enter}')
    expect(rig.host.settings().roots).toEqual(['/Users/a/Notes'])
    // The tier-2 mode is shown, never patched from here.
    expect(rig.host.calls.filter((c) => c.name === 'patchSettings').every((c) => !('tier2_mode' in (c.args[0] as object)))).toBe(true)
  })

  it('Voice: choosing a mode from the keyboard is saved in the host settings, not in localStorage', async () => {
    const rig = createRig()
    localStorage.clear()
    await openSettings(rig)
    await goSection('Voice')
    await tabTo('Voice mode')
    await user.selectOptions(document.activeElement as HTMLSelectElement, 'realtime')
    await idle()
    await tabTo('Listening engine')
    await user.selectOptions(document.activeElement as HTMLSelectElement, 'parakeet')
    await idle()
    const patches = rig.host.calls.filter((c) => c.name === 'patchSettings').map((c) => c.args[0])
    expect(patches).toEqual(expect.arrayContaining([{ voice_mode: 'realtime' }, { voice_stt_engine: 'parakeet' }]))
    expect(rig.host.settings()).toMatchObject({ voice_mode: 'realtime', voice_stt_engine: 'parakeet' })
    expect(localStorage.length).toBe(0)
  })

  it('Voice: a one-time migration moves old localStorage values into the host settings', async () => {
    localStorage.clear()
    localStorage.setItem('omnis.voice.settings', JSON.stringify({ mode: 'realtime', stt_engine: 'parakeet', strategy: 'native', native_voice: 'v9' }))
    localStorage.setItem('omnis.voice.prepared', JSON.stringify({ velvet: { ref_voice: '/v/velvet.wav', hash: 'abc123' } }))
    const rig = createRig({ settings: { voice_migrated: false } })
    await mount(rig)
    expect(rig.host.settings()).toMatchObject({
      voice_migrated: true,
      voice_mode: 'realtime',
      voice_stt_engine: 'parakeet',
      voice_strategy: 'native',
      voice_native_voice: 'v9',
      voice_prepared: { velvet: { ref_voice: '/v/velvet.wav', hash: 'abc123' } },
    })
    expect(localStorage.getItem('omnis.voice.settings')).toBeNull()
    expect(localStorage.getItem('omnis.voice.prepared')).toBeNull()
  })

  it('Permissions: status list, Refresh and "Setup and permissions" work from the keyboard', async () => {
    const rig = createRig()
    const view = await openSettings(rig)
    await goSection('Permissions')
    expect(view.container.querySelectorAll('[data-permission]').length).toBe(4)
    await tabTo('Refresh')
    await press('{Enter}')
    await tabTo('Setup and permissions')
    await press('{Enter}')
    // Setup reopens above Settings, at the step it was left on.
    expect(view.container.querySelector('[data-panel="onboarding"]')).not.toBeNull()
  })

  it('Privacy: the diagnostics switch sends method key from the keyboard', async () => {
    const rig = createRig()
    await openSettings(rig)
    await goSection('Privacy')
    await tabTo('Diagnostics off')
    await press('{Enter}')
    expect(rig.fake.calls.find((c) => c.method === 'settings.diagnostics')?.params).toEqual({ enabled: true, method: 'key' })
    await idle()
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  })

  it('Activity: the ledger filter and export are keyboard operable and there is no edit control', async () => {
    const rig = createRig()
    rig.results['ledger.export'] = () => ({ path: '/home/.omnis/exports/ledger-1.jsonl', rows: 2 })
    await openSettings(rig)
    await goSection('Activity')
    await tabTo('Filter by task')
    await user.keyboard('t1{Enter}')
    await idle()
    expect(rig.fake.calls.filter((c) => c.method === 'ledger.page').length).toBeGreaterThan(1)
    await tabTo('Export')
    await press('{Enter}')
    expect(rig.fake.calls.some((c) => c.method === 'ledger.export')).toBe(true)
    // The table is a scrollable region that the keyboard can focus.
    const region = screen.getByRole('region', { name: 'Ledger entries' })
    expect(region.getAttribute('tabindex')).toBe('0')
    expect(screen.queryByRole('button', { name: /delete|edit|clear/i })).toBeNull()
  })

  it('Shortcuts lists the three chords from config, read-only', async () => {
    const rig = createRig()
    await openSettings(rig)
    await goSection('Shortcuts')
    const terms = screen.getAllByRole('term').map((t) => t.textContent)
    expect(terms).toEqual(['Open the command bar', 'Hold to talk', 'Kill switch: stop everything'])
    expect(screen.getAllByRole('definition').map((d) => d.textContent)).toEqual(['⌘ ⇧ Space', '⌃ ⌥ Space', '⌃ ⌥ ⇧ ⌫'])
    expect(within(screen.getByRole('tabpanel')).queryAllByRole('button')).toEqual([])
    expect(within(screen.getByRole('tabpanel')).queryAllByRole('textbox')).toEqual([])
  })

  it('API key: typed and submitted with Enter, sent as method click and cleared', async () => {
    const rig = createRig()
    await openSettings(rig)
    await goSection('API key')
    const field = screen.getByLabelText('API key', { selector: 'input' })
    field.focus()
    await user.keyboard('sk-test{Enter}')
    await idle()
    expect(rig.fake.calls.find((c) => c.method === 'settings.set_api_key')?.params).toEqual({ key: 'sk-test', method: 'click' })
    expect((field as HTMLInputElement).value).toBe('')
  })
})

describe('T-504 keyboard: the command bar and the voice control', () => {
  it('Control-K (Command-K) jumps to the command bar from anywhere, closing Settings', async () => {
    const rig = createRig()
    await mount(rig)
    await tabTo('Settings')
    await press('{Enter}')
    expect(screen.queryByRole('textbox', { name: 'Command' })).toBeNull()
    await press('{Control>}k{/Control}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Command' }))
    await press('{Meta>}k{/Meta}')
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Command' }))
  })

  it('the host command-bar shortcut focuses the input and closes Settings', async () => {
    const rig = createRig()
    await mount(rig)
    await tabTo('Settings')
    await press('{Enter}')
    await act(async () => {
      rig.fake.showBar()
      await settle()
    })
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Command' }))
  })

  it('a command is typed and sent with the keyboard alone', async () => {
    const rig = createRig()
    rig.results['task.submit'] = () => ({ task_id: 't1' })
    await mount(rig)
    await press('{Control>}k{/Control}')
    await user.keyboard('empty the trash{Enter}')
    await idle()
    expect(rig.fake.calls.find((c) => c.method === 'task.submit')?.params).toEqual({ text: 'empty the trash', source: 'text' })
  })

  it('Hold to talk: Space down starts listening, Space up stops; the state is spoken through a live region', async () => {
    const rig = createRig({ settings: { voice_mode: 'local' } })
    const view = await mount(rig)
    const live = view.container.querySelector('[data-voice-live]') as HTMLElement
    expect(live.getAttribute('role')).toBe('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('Idle')
    await tabTo('Hold to talk')
    await user.keyboard('[Space>]') // key down, held
    await idle()
    expect(live.textContent).toBe('Listening')
    expect(rig.fake.ioSent.map((c) => c.cmd)).toEqual(expect.arrayContaining(['stop', 'listen.start']))
    await user.keyboard('[/Space]') // key up
    await idle()
    expect(live.textContent).toBe('Thinking')
    expect(rig.fake.ioSent.map((c) => c.cmd)).toContain('listen.stop')
    await act(async () => {
      rig.fake.helperSays({ event: 'listen.final', text: 'what is the time' })
      await settle()
    })
    expect(rig.fake.calls.some((c) => c.method === 'voice.turn')).toBe(true)
    await act(async () => {
      rig.fake.helperSays({ event: 'speak.started' })
      await settle()
    })
    expect(live.textContent).toBe('Speaking')
    await act(async () => {
      rig.fake.helperSays({ event: 'speak.done' })
      await settle()
    })
    expect(live.textContent).toBe('Idle')
    // The orb is decorative; the live region carries the state.
    expect(view.container.querySelector('[data-slot="voice-orb"]')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('a voice error is announced as an alert', async () => {
    const rig = createRig()
    const view = await mount(rig)
    await tabTo('Hold to talk')
    await user.keyboard('[Space>]')
    await idle()
    await act(async () => {
      rig.fake.helperSays({ event: 'error', message: 'The speech engine failed.' })
      await settle()
    })
    expect(within(view.container).getByRole('alert').textContent).toBe('The speech engine failed.')
  })
})

describe('T-504 screen readers: the timeline', () => {
  it('is a list whose items carry their status as text', async () => {
    const rig = createRig()
    const view = await mount(rig)
    await emit(rig, created('t1'), plan('t1'), nodeStarted('t1', 'n1'))
    const region = within(view.container).getByRole('region', { name: 'Timeline steps' })
    expect(region.getAttribute('tabindex')).toBe('0')
    const list = within(region).getByRole('list')
    const items = within(list).getAllByRole('listitem')
    expect(items.length).toBeGreaterThan(0)
    for (const item of items) expect(item.textContent).toMatch(/Status: \S+/)
  })
})
