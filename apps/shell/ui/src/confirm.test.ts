import { describe, expect, it } from 'vitest'
import { shellFixture } from './fixtures/shell'
import type { ShellActions } from './model'
import { ConfirmSheetContent } from './panels/Shell'
import { createShellController } from './ipc/controller'
import { created, needsConfirmation } from './testing/events'
import { createFakeBridge } from './testing/fakeBridge'

type Node = { props?: { onClick?: (event: { detail: number }) => void; children?: unknown } } | unknown
function buttons(node: Node, out: Array<{ label: string; click: (event: { detail: number }) => void }> = []) {
  if (Array.isArray(node)) node.forEach((n) => buttons(n, out))
  else if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { props: { onClick?: (event: { detail: number }) => void; children?: unknown } }).props
    if (props.onClick) out.push({ label: String(props.children), click: props.onClick })
    buttons(props.children, out)
  }
  return out
}

function sheetWith(taint: boolean) {
  const sent: Array<Parameters<ShellActions['confirm']>[0]> = []
  const rejected: string[] = []
  const actions: ShellActions = { submit() {}, confirm: (input) => sent.push(input), reject: (id) => rejected.push(id), resumeHuman() {}, cancel() {} }
  const view = {
    ...shellFixture.confirm!,
    items: [
      { ...shellFixture.confirm!.items[0]!, taintSources: taint ? [{ id: 'taint-1', source: 'email', label: 'Email from a@x.com' }] : [] },
      { ...shellFixture.confirm!.items[0]!, nodeId: 'n2' },
    ],
  }
  const found = buttons(ConfirmSheetContent({ view, actions }))
  return { found, sent, rejected }
}

describe('T-305 confirm sheet', () => {
  it('Confirm sheet never sends method voice', async () => {
    const { found, sent } = sheetWith(false)
    const confirm = found.find((b) => b.label === 'Confirm')!
    confirm.click({ detail: 1 })
    confirm.click({ detail: 0 })
    confirm.click({ detail: 2 })
    expect(sent.map((s) => s.method)).toEqual(['click', 'key', 'click'])
    expect(sent.every((s) => (s.method as string) !== 'voice')).toBe(true)

    // And through the real controller and the wire call: no path produces 'voice'.
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'task.confirm': () => ({ task_id: 't1', state: 'running' }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    fake.emit(created('t1'))
    fake.emit(needsConfirmation('t1'))
    const view = controller.getView().confirm!
    const real = buttons(ConfirmSheetContent({ view, actions: controller.actions })).find((b) => b.label === 'Confirm')!
    real.click({ detail: 1 })
    real.click({ detail: 0 })
    await new Promise((r) => setTimeout(r, 0))
    const methods = fake.calls.filter((c) => c.method === 'task.confirm').map((c) => (c.params as { method: string }).method)
    expect(methods).toEqual(['click', 'key'])
  })

  it('confirms every pending node of the task, echoing taint ids', () => {
    const { found, sent } = sheetWith(true)
    found.find((b) => b.label === 'Confirm')!.click({ detail: 1 })
    expect(sent).toEqual([{ taskId: 'task-1', nodeIds: ['n1', 'n2'], taintIds: ['taint-1'], method: 'click' }])
  })

  it('omits taint_ids on the wire when there are none', async () => {
    const fake = createFakeBridge({ 'task.list': () => ({ tasks: [] }), 'task.confirm': () => ({ task_id: 't1', state: 'running' }) })
    const controller = createShellController(fake.bridge)
    await controller.start()
    controller.actions.confirm({ taskId: 't1', nodeIds: ['n2'], taintIds: [], method: 'click' })
    await new Promise((r) => setTimeout(r, 0))
    expect(fake.calls.at(-1)).toEqual({ method: 'task.confirm', params: { task_id: 't1', node_ids: ['n2'], method: 'click' } })
  })

  it('Reject calls task.reject', async () => {
    const { found, rejected } = sheetWith(false)
    found.find((b) => b.label === 'Reject')!.click({ detail: 1 })
    expect(rejected).toEqual(['task-1'])
  })
})
