import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createShellController } from './ipc/controller'
import { reduceEvent, emptyLive, toView } from './ipc/liveState'
import { ApiKeyPanel, Shell, handleApiKeySubmit } from './panels/Shell'
import { created, finished, needsConfirmation, needsHuman, nodeFinished, nodeStarted, plan } from './testing/events'
import { createFakeBridge } from './testing/fakeBridge'

const html = (view: ReturnType<typeof toView>) => renderToStaticMarkup(createElement(Shell, { view, theme: 'light' }))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('T-305 live shell on a fake daemon', () => {
  it('The same components render live events from a fake daemon', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }) })
    const controller = createShellController(fake.bridge)
    await controller.start()

    expect(html(controller.getView())).toContain('idle')

    fake.emit(created('t1'))
    fake.emit(plan('t1'))
    let page = html(controller.getView())
    expect(page).toContain('data-panel="tray"')
    expect(page).toContain('Empty the Trash')
    expect(page).toContain('Plan: 2 steps')

    fake.emit(needsConfirmation('t1', true))
    page = html(controller.getView())
    expect(page).toContain('data-panel="confirm"')
    expect(page).toContain('data-slot="sheet-content"')
    expect(page).toContain('native.trash.empty')
    expect(page).toContain('~/.Trash/a')
    expect(page).toContain('~/.Trash/b')
    expect(page).toContain('tier 3')
    expect(page).toContain('Untrusted email: Email from a@x.com')
    expect(page).toContain('Empty the Trash, 2 items')
    expect(page).toContain('Raised by: glob')
    // whole-graph preview lists every node, including the auto one
    expect(page).toContain('native.display.get_brightness · tier 0 · auto')

    fake.emit(nodeStarted('t1'))
    expect(html(controller.getView())).not.toContain('data-panel="confirm"')
    fake.emit(nodeFinished('t1'))
    fake.emit(finished('t1'))
    page = html(controller.getView())
    expect(page).toContain('Finished')
    expect(page).toContain('succeeded')
  })

  it('T-031 shows the reply under Finished as text, never as markup', () => {
    let live = reduceEvent(emptyLive, created('t1'))
    live = reduceEvent(live, finished('t1', 'Battery is at 82%. <script>alert(1)</script>'))
    expect(live.tasks.t1?.reply).toBe('Battery is at 82%. <script>alert(1)</script>')
    const page = html(toView(live))
    expect(page).toContain('Battery is at 82%. &lt;script&gt;alert(1)&lt;/script&gt;')
    expect(page).not.toContain('<script>alert(1)')
    expect(html(toView(reduceEvent(emptyLive, finished('t2'))))).not.toContain('data-step-detail')
  })

  it('shows the takeover panel for needs_human and clears it when the node restarts', () => {
    let live = reduceEvent(emptyLive, created('t1'))
    live = reduceEvent(live, needsHuman('t1'))
    expect(html(toView(live))).toContain('CAPTCHA on the bank site')
    live = reduceEvent(live, nodeStarted('t1', 'login'))
    expect(html(toView(live))).not.toContain('data-panel="takeover"')
  })

  it('submit sends task.submit with source text', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'task.submit': () => ({ task_id: 't1' }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    controller.actions.submit('empty the trash')
    await tick()
    expect(fake.calls.at(-1)).toEqual({ method: 'task.submit', params: { text: 'empty the trash', source: 'text' } })
  })

  it('submit with source voice sends task.submit with source voice', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'task.submit': () => ({ task_id: 't1' }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    await controller.actions.submit('empty the trash', 'voice')
    expect(fake.calls.at(-1)).toEqual({ method: 'task.submit', params: { text: 'empty the trash', source: 'voice' } })
  })

  it('answers the router question instead of starting a new task', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'task.answer': () => ({ task_id: 't1', state: 'planning' }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    const { event } = await import('./testing/events')
    fake.emit(created('t1'))
    fake.emit(event('task.needs_input', { task_id: 't1', question: 'Which folder?' }))
    expect(html(controller.getView())).toContain('Which folder?')
    controller.actions.submit('Downloads')
    await tick()
    expect(fake.calls.at(-1)).toEqual({ method: 'task.answer', params: { task_id: 't1', text: 'Downloads' } })
  })

  it('T-023a: the API key field calls settings.set_api_key with method click and is not rendered without the action', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'settings.set_api_key': () => ({ stored: true }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    const page = renderToStaticMarkup(createElement(ApiKeyPanel, { actions: controller.actions }))
    expect(page).toContain('data-panel="api-key"')
    expect(page).toContain('type="password"')
    expect(html(controller.getView())).not.toContain('data-panel="api-key"')
    expect(handleApiKeySubmit('   ', controller.actions)).toBe(false)
    expect(handleApiKeySubmit(' sk-test ', controller.actions)).toBe(true)
    await tick()
    expect(fake.calls.at(-1)).toEqual({ method: 'settings.set_api_key', params: { key: 'sk-test', method: 'click' } })
    expect(controller.getView().notice).toBeNull()
  })

  it('takeover actions call task.resume_human and task.cancel', async () => {
    const fake = createFakeBridge({
      'task.list': () => ({ tasks: [] }),
      'task.resume_human': () => ({ task_id: 't1', state: 'running' }),
      'task.cancel': () => ({ task_id: 't1', state: 'aborted' }),
    })
    const controller = createShellController(fake.bridge)
    await controller.start()
    controller.actions.resumeHuman('t1', 'login')
    controller.actions.cancel('t1')
    await tick()
    expect(fake.calls.map((c) => c.method).slice(-2)).toEqual(['task.resume_human', 'task.cancel'])
    expect(fake.calls.at(-2)?.params).toEqual({ task_id: 't1', node_id: 'login' })
  })

  it('a waiting confirmation stays on screen when the user starts another task (review 2026-10-23)', () => {
    let live = reduceEvent(emptyLive, created('t1'))
    live = reduceEvent(live, plan('t1'))
    live = reduceEvent(live, needsConfirmation('t1'))
    live = reduceEvent(live, created('t2', 'What is my battery level'))
    const view = toView(live)
    expect(view.confirm?.taskId).toBe('t1')
    // The timeline follows the newest task; the confirmation does not.
    expect(view.timeline.some((step) => /battery/i.test(step.title))).toBe(true)
  })

  it('keeps at most 50 finished tasks, and never drops an unfinished one', () => {
    let live = reduceEvent(emptyLive, created('waiting'))
    live = reduceEvent(live, needsConfirmation('waiting'))
    for (let i = 0; i < 60; i += 1) {
      live = reduceEvent(live, created(`done${i}`))
      live = reduceEvent(live, finished(`done${i}`))
    }
    expect(live.order).toHaveLength(51)
    expect(live.tasks.waiting).toBeDefined()
    expect(live.tasks.done0).toBeUndefined()
    expect(live.tasks.done59).toBeDefined()
  })

  it('a failed call is shown, not swallowed', async () => {
    const fake = createFakeBridge({
      'task.list': () => ({ tasks: [] }),
      'task.submit': () => {
        throw new Error('the daemon is not reachable')
      },
    })
    const controller = createShellController(fake.bridge)
    await controller.start()
    controller.actions.submit('x')
    await tick()
    expect(html(controller.getView())).toContain('the daemon is not reachable')
  })

  it('catches up on an unfinished task after a reload', async () => {
    const fake = createFakeBridge({
      'task.list': () => ({ tasks: [{ task_id: 't9', state: 'needs_confirmation', source: 'text', text_excerpt: 'Empty the Trash', created_at: 'a', updated_at: 'b' }] }),
      'task.status': () => ({
        task_id: 't9',
        state: 'needs_confirmation',
        source: 'text',
        text_excerpt: 'Empty the Trash',
        created_at: 'a',
        updated_at: 'b',
        question: null,
        reason: null,
        confirmations: [{ node_id: 'n2', capability_id: 'native.trash.empty', tier: 3, targets: ['~/.Trash/a'], readback: 'Empty the Trash, 1 item', voice_can_approve: false, taint_sources: [] }],
        waiting: [],
        nodes: [],
      }),
    })
    const controller = createShellController(fake.bridge)
    await controller.start()
    expect(html(controller.getView())).toContain('~/.Trash/a')
  })

  it('dispose unsubscribes from the bridge', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    expect(fake.listenerCount()).toBe(1)
    controller.dispose()
    expect(fake.listenerCount()).toBe(0)
  })
})
