import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { event, plan } from '../testing/events'
import { createOnboardingFlow, STEPS } from './flow'
import { PERMISSION_NAMES } from './hostApi'
import { createFakeHost } from './fakeHost'
import { OnboardingPanel, Overview } from './OnboardingPanel'
import { MicExplainer, PermissionCard, formatChord } from './PermissionCard'
import { NEEDS_NO_PERMISSION, PERMISSION_FOR_CAPABILITY, createPermissionsController, needsNoPermission, permissionForCapability } from './permissions'

function setup(options: Parameters<typeof createFakeHost>[0] = {}) {
  const fake = createFakeHost(options)
  const permissions = createPermissionsController(fake.host)
  const flow = createOnboardingFlow(fake.host, permissions)
  return { ...fake, permissions, flow }
}

const denied = (taskId: string, capabilityId: string, nodeId = 'n1') =>
  event('task.node_finished', {
    task_id: taskId,
    node_id: nodeId,
    capability_id: capabilityId,
    status: 'failed',
    tier: 1,
    rung: 'T0',
    undo_handle: null,
    summary: { ok: false, dry_run: false, error_code: 'E_DENIED', fields: [], scalars: {}, untrusted_source: null },
  })

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('T-501 onboarding flow', () => {
  it('a fresh install opens setup at the welcome step, with the kill switch read from the shortcut config', async () => {
    const { flow, permissions } = setup({ shortcuts: { command_bar: 'Control+B', push_to_talk: 'Control+P', kill_switch: 'Control+Alt+Shift+K' } })
    await flow.start()
    expect(flow.store.get()).toMatchObject({ ready: true, open: true, step: 0 })
    const html = renderToStaticMarkup(createElement(OnboardingPanel, { flow, permissions, apiKey: null, voice: null }))
    expect(html).toContain('data-step="welcome"')
    expect(html).toContain('data-kill-switch')
    expect(html).toContain(formatChord('Control+Alt+Shift+K'))
    expect(html).toContain('stay on this Mac')
  })

  it('walks the five steps, saving the step each time, and finishing marks it done', async () => {
    const host = setup()
    await host.flow.start()
    const seen: string[] = []
    for (let i = 0; i < STEPS.length; i += 1) {
      seen.push(STEPS[host.flow.store.get().step] as string)
      if (i < STEPS.length - 1) await host.flow.next()
    }
    expect(seen).toEqual(['welcome', 'api_key', 'folders', 'voice', 'permissions'])
    expect(host.settings().onboarding_step).toBe(4)
    expect(host.settings().onboarded).toBe(false)
    await host.flow.next()
    expect(host.settings()).toMatchObject({ onboarded: true, onboarding_step: 0 })
    expect(host.flow.store.get().open).toBe(false)
  })

  it('skipping closes setup and Settings resumes at the saved step', async () => {
    const host = setup()
    await host.flow.start()
    await host.flow.next()
    await host.flow.next()
    await host.flow.skip()
    expect(host.settings().onboarded).toBe(true)
    expect(host.flow.store.get().open).toBe(false)
    host.flow.reopen()
    expect(host.flow.store.get()).toMatchObject({ open: true, step: 2 })
  })

  it('setup resumes after a restart at the step that was saved', async () => {
    const host = setup({ settings: { onboarded: false, onboarding_step: 3 } })
    await host.flow.start()
    expect(host.flow.store.get()).toMatchObject({ open: true, step: 3 })
    const done = setup({ settings: { onboarded: true } })
    await done.flow.start()
    expect(done.flow.store.get().open).toBe(false)
  })

  it('back never goes below the first step', async () => {
    const host = setup()
    await host.flow.start()
    await host.flow.back()
    expect(host.flow.store.get().step).toBe(0)
  })

  it('folders are added through the picker, de-duplicated, and removed', async () => {
    const host = setup({ picks: ['/Users/a/Docs', '/Users/a/Docs', null, '/Users/a/Code'] })
    await host.flow.start()
    await host.flow.addFolder()
    await host.flow.addFolder()
    await host.flow.addFolder()
    expect(host.settings().roots).toEqual(['/Users/a/Docs'])
    await host.flow.addFolder()
    expect(host.settings().roots).toEqual(['/Users/a/Docs', '/Users/a/Code'])
    await host.flow.removeFolder('/Users/a/Docs')
    expect(host.settings().roots).toEqual(['/Users/a/Code'])
  })

  it('shows a failed save instead of swallowing it', async () => {
    const host = setup()
    await host.flow.start()
    const broken = { ...host.host, patchSettings: async () => Promise.reject(new Error('settings.json is invalid')) }
    const flow = createOnboardingFlow(broken, host.permissions)
    await flow.start()
    await flow.next()
    expect(flow.store.get().error).toBe('settings.json is invalid')
    expect(flow.store.get().step).toBe(0)
  })

  it('the voice step reuses the voice settings panel and the API key step the key panel', async () => {
    const host = setup({ settings: { onboarding_step: 3 } })
    await host.flow.start()
    const voice = createElement('i', { 'data-panel': 'voice-settings' })
    const html = renderToStaticMarkup(createElement(OnboardingPanel, { flow: host.flow, permissions: host.permissions, apiKey: null, voice }))
    expect(html).toContain('data-panel="voice-settings"')
    expect(html).toContain('Install')
    await host.flow.back()
    await host.flow.back()
    const key = createElement('i', { 'data-panel': 'api-key' })
    expect(renderToStaticMarkup(createElement(OnboardingPanel, { flow: host.flow, permissions: host.permissions, apiKey: key, voice: null }))).toContain('data-panel="api-key"')
  })
})

describe('T-501 permission status', () => {
  it('the overview is status only: it probes without arguments and requests nothing', async () => {
    const host = setup({ status: { accessibility: 'denied', screen_recording: 'not_determined', microphone: 'granted', automation: 'restricted' } })
    await host.flow.start()
    for (let i = 0; i < STEPS.length - 1; i += 1) await host.flow.next()
    expect(host.flow.store.get().step).toBe(STEPS.length - 1)
    const probes = host.calls.filter((c) => c.name === 'permissionsStatus')
    expect(probes.length).toBeGreaterThan(0)
    for (const probe of probes) expect(probe.args).toEqual([])
    expect(host.names()).not.toContain('openPrivacyPane')
    const html = renderToStaticMarkup(createElement(OnboardingPanel, { flow: host.flow, permissions: host.permissions, apiKey: null, voice: null }))
    for (const name of PERMISSION_NAMES) expect(html).toContain(`data-permission="${name}"`)
    expect(html).toContain('data-state="denied"')
    expect(html).toContain('Not asked yet')
    expect(html).toContain('Restricted by your Mac')
    expect(html).not.toContain('Open System Settings')
  })

  it('says so when the probe cannot run, instead of showing stale grants', async () => {
    const host = setup({ probeFails: true })
    await host.permissions.refresh()
    expect(host.permissions.store.get()).toMatchObject({ status: null, statusError: 'the macOS helper is not configured' })
  })
})

describe('T-501 just-in-time permissions', () => {
  it('an E_DENIED on a mapped capability opens the card with Open System Settings and Check again', async () => {
    const host = setup({ status: { accessibility: 'denied', screen_recording: 'granted', microphone: 'granted', automation: 'granted' } })
    host.permissions.handleTaskEvent(denied('t1', 'gui.ax.press'))
    expect(host.permissions.store.get().card).toEqual({ permission: 'accessibility', feature: 'gui.ax.press' })
    const html = renderToStaticMarkup(createElement(PermissionCard, { controller: host.permissions }))
    expect(html).toContain('data-panel="permission-card"')
    expect(html).toContain('Accessibility is off')
    expect(html).toContain('gui.ax.press')
    expect(html).toContain('Open System Settings')
    expect(html).toContain('Check again')
    expect(html).toContain('Only this feature is paused')
  })

  it('not_applicable permissions show no card and no overview row (Windows, Linux)', async () => {
    const none = { accessibility: 'not_applicable', screen_recording: 'not_applicable', microphone: 'not_applicable', automation: 'not_applicable' } as const
    const host = setup({ status: none })
    await host.permissions.refresh()
    host.permissions.handleTaskEvent(denied('t1', 'gui.ax.press'))
    host.permissions.handleTaskEvent(denied('t2', 'media.screen.capture'))
    expect(host.permissions.store.get().card).toBeNull()
    const html = renderToStaticMarkup(createElement(Overview, { permissions: host.permissions }))
    expect(html).not.toContain('data-permission=')
    expect(html).toContain('No permissions are needed on this system')
    expect(host.permissions.micGate.intercept('press')).toBe(true) // the one-time explainer, not a denial
    await host.permissions.acknowledgeMic()
    expect(host.permissions.micGate.intercept('press')).toBe(false)
  })

  it('a mixed status hides only the not_applicable rows', async () => {
    const host = setup({ status: { accessibility: 'not_applicable', screen_recording: 'granted', microphone: 'denied', automation: 'not_applicable' } })
    await host.permissions.refresh()
    const html = renderToStaticMarkup(createElement(Overview, { permissions: host.permissions }))
    expect(html).toContain('data-permission="microphone"')
    expect(html).toContain('data-permission="screen_recording"')
    expect(html).not.toContain('data-permission="accessibility"')
    host.permissions.handleTaskEvent(denied('t1', 'gui.ax.press'))
    expect(host.permissions.store.get().card).toBeNull()
  })

  it('maps screen recording and scripted app control', () => {
    const host = setup()
    host.permissions.handleTaskEvent(denied('t1', 'media.screen.capture'))
    expect(host.permissions.store.get().card?.permission).toBe('screen_recording')
    host.permissions.handleTaskEvent(denied('t2', 'util.calendar.run'))
    expect(host.permissions.store.get().card?.permission).toBe('automation')
    host.permissions.handleTaskEvent(denied('t3', 'gui.vision.screenshot'))
    expect(host.permissions.store.get().card?.permission).toBe('screen_recording')
    expect(permissionForCapability('gui.vision.click')).toBe('accessibility')
  })

  it('a task.failed that names only a node is mapped through the plan', () => {
    const host = setup()
    host.permissions.handleTaskEvent(
      event('task.plan', {
        task_id: 't9',
        source: 'planner',
        path: 'direct',
        nodes: [{ node_id: 'n1', capability_id: 'gui.ax.press', tier: 1, base_tier: 1, depends_on: [], escalations: [], targets: [], confirmation: 'auto', voice_can_approve: true, readback: '' }],
        notifications: [],
        confirmations: [],
      }),
    )
    host.permissions.handleTaskEvent(event('task.failed', { task_id: 't9', reason: 'denied', error_code: 'E_DENIED', node_id: 'n1' }))
    expect(host.permissions.store.get().card?.permission).toBe('accessibility')
  })

  it('no card for a denial that is not a permission, other errors, or an unmapped capability', () => {
    const host = setup()
    host.permissions.handleTaskEvent(denied('t1', 'native.audio.set_volume'))
    host.permissions.handleTaskEvent(event('task.failed', { task_id: 't1', reason: 'x', error_code: 'E_DENIED', node_id: null }))
    host.permissions.handleTaskEvent(event('task.failed', { task_id: 't1', reason: 'x', error_code: 'E_TIMEOUT', node_id: 'n1' }))
    expect(host.permissions.store.get().card).toBeNull()
    expect(plan('t1')).toBeTruthy()
  })

  it('Open System Settings opens exactly the permission named, once per click, and nothing retries', async () => {
    const host = setup()
    host.permissions.handleTaskEvent(denied('t1', 'media.screen.record'))
    host.permissions.handleTaskEvent(denied('t1', 'media.screen.record'))
    await settle()
    expect(host.calls).toEqual([])
    await host.permissions.openSettings('screen_recording')
    expect(host.calls).toEqual([{ name: 'openPrivacyPane', args: ['screen_recording'] }])
  })

  it('Check again is one probe; the card closes only when the grant is there', async () => {
    const host = setup({ status: { accessibility: 'denied', screen_recording: 'granted', microphone: 'granted', automation: 'granted' } })
    host.permissions.handleTaskEvent(denied('t1', 'gui.ax.press'))
    await host.permissions.checkAgain()
    expect(host.permissions.store.get().card).not.toBeNull()
    expect(host.names().filter((n) => n === 'permissionsStatus')).toHaveLength(1)
    host.setStatus({ accessibility: 'granted', screen_recording: 'granted', microphone: 'granted', automation: 'granted' })
    await host.permissions.checkAgain()
    expect(host.permissions.store.get().card).toBeNull()
  })

  it('a System Settings failure is shown on the card', async () => {
    const host = setup()
    const failing = createPermissionsController({ ...host.host, openPrivacyPane: async () => Promise.reject(new Error('System Settings did not open')) })
    failing.handleTaskEvent(denied('t1', 'gui.ax.press'))
    await failing.openSettings('accessibility')
    expect(renderToStaticMarkup(createElement(PermissionCard, { controller: failing }))).toContain('System Settings did not open')
  })
})

describe('T-501 microphone', () => {
  it('the first press shows the explainer and does not reach the voice client; the matching release is held too', async () => {
    const host = setup()
    await host.permissions.start()
    expect(host.permissions.micGate.intercept('press')).toBe(true)
    expect(host.permissions.micGate.intercept('release')).toBe(true)
    expect(host.permissions.store.get().micExplainer).toBe(true)
    const html = renderToStaticMarkup(createElement(MicExplainer, { controller: host.permissions, chord: 'Control+Alt+Space' }))
    expect(html).toContain('Omnis listens only while you hold the key')
    expect(html).toContain('Got it')
    expect(host.names()).not.toContain('permissionsStatus')
    expect(host.names()).not.toContain('openPrivacyPane')
  })

  it('after Got it the explainer never shows again and presses pass; the choice is persisted', async () => {
    const host = setup()
    await host.permissions.start()
    host.permissions.micGate.intercept('press')
    await host.permissions.acknowledgeMic()
    expect(host.settings().mic_explained).toBe(true)
    expect(host.permissions.micGate.intercept('press')).toBe(false)
    expect(host.permissions.micGate.intercept('release')).toBe(false)
    expect(host.permissions.store.get().micExplainer).toBe(false)
    const again = createPermissionsController(host.host)
    await again.start()
    expect(again.micGate.intercept('press')).toBe(false)
  })

  it('a denied microphone degrades only voice: the press is held back and the card names the reason', async () => {
    const host = setup({ settings: { mic_explained: true }, status: { accessibility: 'granted', screen_recording: 'granted', microphone: 'denied', automation: 'granted' } })
    await host.permissions.start()
    await host.permissions.refresh()
    expect(host.permissions.micGate.intercept('press')).toBe(true)
    expect(host.permissions.store.get().card).toEqual({ permission: 'microphone', feature: 'voice' })
    host.setStatus({ accessibility: 'granted', screen_recording: 'granted', microphone: 'granted', automation: 'granted' })
    await host.permissions.checkAgain()
    expect(host.permissions.micGate.intercept('release')).toBe(true)
    expect(host.permissions.micGate.intercept('press')).toBe(false)
  })

  it('not_determined lets the press through: the OS prompt comes from the voice helper, not from here', async () => {
    const host = setup({ settings: { mic_explained: true }, status: { accessibility: 'granted', screen_recording: 'granted', microphone: 'not_determined', automation: 'granted' } })
    await host.permissions.start()
    await host.permissions.refresh()
    expect(host.permissions.micGate.intercept('press')).toBe(false)
    expect(host.names()).not.toContain('openPrivacyPane')
  })
})

describe('T-501 capability table', () => {
  const root = path.resolve(import.meta.dirname, '../../../../..')

  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      if (entry.name === 'node_modules') return []
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) return walk(full)
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : []
    })
  }

  /** Capability ids appear as quoted dotted literals in the tool servers' sources. */
  function servedIds(): string[] {
    const dirs = ['packages/tools/native-os/server/src', 'packages/tools/gui-automation', 'packages/tools/files-media/media']
    const ids = new Set<string>()
    for (const dir of dirs) {
      for (const file of walk(path.join(root, dir))) {
        for (const match of readFileSync(file, 'utf8').matchAll(/'((?:native|util|gui|media|vision)(?:\.[a-z_]+){2,})'/g)) ids.add(match[1] as string)
      }
    }
    return [...ids].sort()
  }

  it('every capability id the helpers serve is mapped to a permission or listed as needing none', () => {
    const ids = servedIds()
    expect(ids.length).toBeGreaterThan(25)
    const unclassified = ids.filter((id) => permissionForCapability(id) === null && !needsNoPermission(id))
    expect(unclassified).toEqual([])
  })

  it('no id is both mapped and listed as needing none', () => {
    const both = servedIds().filter((id) => permissionForCapability(id) !== null && needsNoPermission(id))
    expect(both).toEqual([])
  })

  it('the table only names the four permissions, and the none list has no mapped prefix', () => {
    for (const permission of Object.values(PERMISSION_FOR_CAPABILITY)) expect(PERMISSION_NAMES).toContain(permission)
    for (const prefix of NEEDS_NO_PERMISSION) expect(permissionForCapability(`${prefix}x`)).toBeNull()
  })

  it('the brief examples hold', () => {
    expect(permissionForCapability('gui.ax.find')).toBe('accessibility')
    expect(permissionForCapability('media.capture.screen')).toBe('screen_recording')
    expect(permissionForCapability('media.recording.start')).toBe('screen_recording')
    expect(permissionForCapability('native.audio.set_volume')).toBeNull()
  })
})
