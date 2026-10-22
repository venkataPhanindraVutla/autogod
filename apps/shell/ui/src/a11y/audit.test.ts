// @vitest-environment jsdom
import { createElement } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { event, created, needsConfirmation, needsHuman, nodeStarted, plan } from '../testing/events'
import { audit, createRig, hostRouter, installDomShims, settle, tierTwoConfirmation, type Rig } from '../testing/rig'

const holder = vi.hoisted(() => ({ invoke: async (_command: string, _args?: unknown): Promise<unknown> => Promise.reject(new Error('no host in this test')) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: (command: string, args?: unknown) => holder.invoke(command, args) }))

/**
 * T-504 accessibility audit: axe-core over the real shell in every fixture state. Zero serious or critical
 * violations. jsdom has no layout, so colour contrast is covered by contrast.test.ts instead.
 */
const summary: Array<{ state: string; blocking: number; others: string[] }> = []

async function mount(rig: Rig) {
  holder.invoke = hostRouter(() => rig.host)
  const view = render(rig.element())
  await act(async () => {
    await settle()
  })
  return view
}

async function check(state: string, root: Element) {
  const result = await audit(root)
  summary.push({ state, blocking: result.blocking.length, others: result.others })
  expect(result.blocking, `${state}: ${JSON.stringify(result.blocking, null, 1)}`).toEqual([])
}

const emit = (rig: Rig, ...events: Array<ReturnType<typeof created>>) =>
  act(async () => {
    for (const e of events) rig.fake.emit(e)
    await settle()
  })

beforeAll(installDomShims)
afterEach(cleanup)
afterAll(() => {
  const total = summary.reduce((n, s) => n + s.blocking, 0)
  const moderate = summary.reduce((n, s) => n + s.others.length, 0)
  console.info(`axe: ${summary.length} states audited, ${total} serious or critical violations, ${moderate} moderate or minor`)
  for (const row of summary.filter((s) => s.others.length > 0)) console.info(`  ${row.state}: ${[...new Set(row.others)].join(', ')}`)
})

describe('T-504 axe audit of every panel state', () => {
  it('the audit itself catches a serious violation (so a clean result means something)', async () => {
    const view = render(createElement('div', null, createElement('button'), createElement('img', { src: 'x.png' })))
    const result = await audit(view.container)
    expect(result.blocking.map((v) => v.id).sort()).toEqual(['button-name', 'image-alt'])
  })

  it('idle', async () => {
    const view = await mount(createRig())
    await check('idle', view.container)
  })

  it('running', async () => {
    const rig = createRig()
    const view = await mount(rig)
    await emit(rig, created('t1'), plan('t1'), nodeStarted('t1', 'n1'))
    expect(screen.getAllByRole('listitem').length).toBeGreaterThan(0)
    await check('running', view.container)
  })

  it('confirm, tier 3', async () => {
    const rig = createRig()
    const view = await mount(rig)
    await emit(rig, created('t1'), needsConfirmation('t1'))
    expect(screen.getByRole('dialog')).toBeTruthy()
    await check('confirm tier 3', document.body)
    expect(view.container).toBeTruthy()
  })

  it('confirm, tier 3 with an untrusted source', async () => {
    const rig = createRig()
    await mount(rig)
    await emit(rig, created('t1'), needsConfirmation('t1', true))
    await check('confirm tier 3 with taint', document.body)
  })

  it('confirm, tier 2', async () => {
    const rig = createRig()
    await mount(rig)
    await emit(rig, created('t1'), tierTwoConfirmation('t1'))
    await check('confirm tier 2', document.body)
  })

  it('confirm dismissed with Escape, task still waiting', async () => {
    const rig = createRig()
    await mount(rig)
    await emit(rig, created('t1'), needsConfirmation('t1'))
    await userEvent.keyboard('{Escape}')
    await act(async () => {
      await settle()
    })
    expect(screen.queryByRole('dialog')).toBeNull()
    await check('confirm dismissed', document.body)
  })

  it('takeover', async () => {
    const rig = createRig()
    const view = await mount(rig)
    await emit(rig, created('t1'), needsHuman('t1'))
    await check('takeover', view.container)
  })

  for (const [index, step] of ['welcome', 'api_key', 'folders', 'voice', 'permissions'].entries()) {
    it(`onboarding, ${step} step`, async () => {
      const rig = createRig({ settings: { onboarded: false, onboarding_step: index } })
      const view = await mount(rig)
      expect(view.container.querySelector(`[data-step="${step}"]`)).not.toBeNull()
      await check(`onboarding ${step}`, view.container)
    })
  }

  it('permission card and the microphone explainer', async () => {
    const rig = createRig({ settings: { mic_explained: false }, status: { accessibility: 'denied', screen_recording: 'granted', microphone: 'granted', automation: 'granted' } })
    const view = await mount(rig)
    await emit(
      rig,
      event('task.node_finished', {
        task_id: 't1',
        node_id: 'n1',
        capability_id: 'native.window.move',
        status: 'failed',
        tier: 1,
        rung: 'T0',
        undo_handle: null,
        summary: { ok: false, dry_run: false, error_code: 'E_DENIED', fields: [], scalars: {}, untrusted_source: null },
      }),
    )
    await act(async () => {
      rig.fake.press('press')
      await settle()
    })
    expect(view.container.querySelector('[data-panel="permission-card"]')).not.toBeNull()
    expect(view.container.querySelector('[data-panel="mic-explainer"]')).not.toBeNull()
    await check('permission card and mic explainer', view.container)
  })

  describe('settings sections', () => {
    for (const label of ['General', 'Voice', 'Permissions', 'Privacy', 'Activity', 'Shortcuts', 'API key']) {
      it(label, async () => {
        const rig = createRig()
        const view = await mount(rig)
        await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
        await userEvent.click(screen.getByRole('tab', { name: label }))
        await act(async () => {
          await settle()
        })
        await check(`settings ${label}`, view.container)
      })
    }

    it('Activity with a broken chain, and Privacy with diagnostics on', async () => {
      const rig = createRig()
      rig.results['ledger.verify'] = () => ({ ok: false, seq: 2, reason: 'hash mismatch' })
      rig.results['diagnostics.status'] = () => ({ enabled: true, events: 12, bytes: 3456 })
      const view = await mount(rig)
      await userEvent.click(screen.getByRole('button', { name: 'Settings' }))
      await userEvent.click(screen.getByRole('tab', { name: 'Activity' }))
      await act(async () => {
        await settle()
      })
      expect(view.container.textContent).toContain('Chain broken at #2')
      await check('ledger, chain broken', view.container)
      await userEvent.click(screen.getByRole('tab', { name: 'Privacy' }))
      await act(async () => {
        await settle()
      })
      await check('diagnostics on', view.container)
    })
  })
})
