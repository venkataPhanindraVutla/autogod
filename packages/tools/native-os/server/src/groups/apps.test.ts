import { testGrant } from '@omnis/shared/testing/grant'
import type { Grant } from '@omnis/shared'
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import type { NativeOsTool, NativeOsToolResult } from '../registry.js'
import { createNativeOsRegistry } from '../registry.js'
import {
  appTools,
  bindAppsBridge,
  resetAppsForTests,
  tileRect,
  VIRTUAL_DESKTOP_LIMIT,
  type AppsBridge,
  type Rect,
} from './apps.js'

const screen: Rect = { x: 0, y: 25, width: 1920, height: 1055 }
const oddScreen: Rect = { x: -100, y: 0, width: 101, height: 80 }

interface Win {
  id: string
  app: string
  frame: Rect
  minimized: boolean
  fullscreen: boolean
  maximized: boolean
  focused: boolean
}

function ok(after: unknown, dryRun: boolean): NativeOsToolResult {
  return {
    ok: true,
    dry_run: dryRun,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'the helper does not undo',
  }
}

function err(code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT', explanation: string, dryRun: boolean): NativeOsToolResult {
  return {
    ok: false,
    dry_run: dryRun,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the helper refused the request',
    error: { code, explanation },
  }
}

function readInt(value: string | undefined): number | undefined {
  if (value === undefined || !/^-?[0-9]+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) ? parsed : undefined
}

function readFrame(params: Record<string, string>): Rect | undefined {
  const x = readInt(params.x)
  const y = readInt(params.y)
  const width = readInt(params.width)
  const height = readInt(params.height)
  if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined
  if (width < 1 || height < 1) return undefined
  return { x, y, width, height }
}

class FakeOs implements AppsBridge {
  readonly calls: string[] = []
  deny = new Set<string>()
  denyText = 'Accessibility is denied'
  lie = new Set<string>()
  denyWindow = new Set<string>()
  private readonly installed = new Set<string>()
  private readonly running = new Set<string>()
  private readonly pids = new Map<string, number>()
  private readonly windows = new Map<string, Win>()
  private nextPid = 100

  install(app: string, running = false): void {
    this.installed.add(app)
    if (!running) return
    this.running.add(app)
    if (!this.pids.has(app)) {
      this.pids.set(app, this.nextPid)
      this.nextPid += 1
    }
  }

  addWindow(app: string, id: string, frame: Rect = { x: 10, y: 20, width: 300, height: 200 }, focused = false): void {
    this.install(app, true)
    if (focused) this.focusOnly(id)
    this.windows.set(id, {
      id,
      app,
      frame: { ...frame },
      minimized: false,
      fullscreen: false,
      maximized: false,
      focused,
    })
  }

  window(id: string): Win | undefined {
    const window = this.windows.get(id)
    return window ? this.clone(window) : undefined
  }

  isRunning(app: string): boolean {
    return this.running.has(app)
  }

  async call(request: {
    id: string
    method: string
    params?: Record<string, string>
    dry_run?: boolean
  }): Promise<NativeOsToolResult> {
    this.calls.push(request.method)
    const dry = request.dry_run === true
    const params = request.params ?? {}
    if (this.deny.has(request.method)) return err('E_DENIED', this.denyText, dry)
    if (
      request.method === 'windows.focus' &&
      params.action === 'minimize' &&
      params.window_id !== undefined &&
      this.denyWindow.has(params.window_id)
    ) {
      return err('E_DENIED', 'Accessibility is denied', dry)
    }
    if (!dry && !this.lie.has(request.method)) this.apply(request.method, params)
    const after = this.afterFor(request.method, params)
    if (after === undefined) return err('E_UNSUPPORTED', 'the window does not exist', dry)
    return ok(after, dry)
  }

  private apply(method: string, params: Record<string, string>): void {
    const app = params.app
    if (method === 'apps.launch' && app && this.installed.has(app)) {
      this.running.add(app)
      this.pids.set(app, this.nextPid)
      this.nextPid += 1
      return
    }
    if ((method === 'apps.term' || method === 'apps.kill') && app) {
      this.running.delete(app)
      this.pids.delete(app)
      return
    }
    const window = params.window_id ? this.windows.get(params.window_id) : undefined
    if (!window) return
    if (method === 'windows.set_frame') {
      const frame = readFrame(params)
      if (!frame || !['true', 'false'].includes(params.minimized ?? '')) return
      window.frame = frame
      window.minimized = params.minimized === 'true'
      window.fullscreen = params.fullscreen === 'true'
      window.maximized = params.maximized === 'true'
      if (params.focused === 'true') this.focusOnly(window.id)
      else window.focused = false
      return
    }
    if (method !== 'windows.focus') return
    if (params.action === 'focus') {
      window.minimized = false
      this.focusOnly(window.id)
      return
    }
    if (params.action === 'minimize') {
      window.minimized = true
      window.focused = false
      return
    }
    if (params.action === 'restore') {
      window.minimized = false
      window.fullscreen = false
      window.maximized = false
      return
    }
    const frame = readFrame(params)
    if (!frame) return
    window.frame = frame
    window.minimized = false
    if (params.action === 'maximize') {
      window.maximized = true
      window.fullscreen = false
    } else if (params.action === 'fullscreen') {
      window.fullscreen = true
      window.maximized = false
    }
  }

  private afterFor(method: string, params: Record<string, string>): unknown {
    if (method === 'apps.inspect' || method === 'apps.launch' || method === 'apps.term' || method === 'apps.kill') {
      if (!params.app) return undefined
      const running = this.running.has(params.app)
      return {
        installed: this.installed.has(params.app),
        running,
        pid: running ? (this.pids.get(params.app) ?? null) : null,
        windows: [...this.windows.values()].filter((window) => window.app === params.app).map((window) => this.clone(window)),
      }
    }
    if (method === 'windows.list') {
      return { windows: [...this.windows.values()].map((window) => this.clone(window)), focused_id: this.focusedId() }
    }
    const window = params.window_id ? this.windows.get(params.window_id) : undefined
    if (method === 'windows.inspect') {
      return window ? { window: this.clone(window), focused_id: this.focusedId() } : undefined
    }
    if (method === 'windows.set_frame' || method === 'windows.focus') return window ? this.clone(window) : undefined
    return undefined
  }

  private focusOnly(id: string): void {
    for (const window of this.windows.values()) window.focused = window.id === id
  }

  private focusedId(): string | null {
    for (const window of this.windows.values()) if (window.focused) return window.id
    return null
  }

  private clone(window: Win): Win {
    return { ...window, frame: { ...window.frame } }
  }
}

function byId(id: string): NativeOsTool {
  const found = appTools.find((tool) => tool.id === id)
  if (!found) throw new Error(`missing ${id}`)
  return found
}

/** The executor's grant after a click; pass another grant (or null for none) to prove a refusal. */
function live(key: string, grant: Grant | null = testGrant()) {
  return { dryRun: false, idempotencyKey: key, grant: grant ?? undefined, signal: undefined }
}

function dry(key = 'dry') {
  return { dryRun: true, idempotencyKey: key, grant: testGrant({ tier: 0, method: 'auto' }), signal: undefined }
}

let fake: FakeOs

beforeEach(() => {
  resetAppsForTests()
  fake = new FakeOs()
  bindAppsBridge(fake)
})

describe('T-105 native apps and windows', () => {
  it('KILL is tier 3', async () => {
    const kill = byId('native.app.kill')
    expect(kill.tier).toBe(3)
    expect(kill.dry_run).toBe(true)
    expect(kill.rungs).toEqual(['T0'])
    expect(kill.idempotency_key).toBe('native.app.kill')
    expect(kill.tier_escalation).toEqual([])
    fake.install('Notes', true)

    const secret = await kill.run({ app: 'sk-shouldnotleak' }, live('secret'))
    expect(secret.error?.code).toBe('E_DENIED')
    expect(JSON.stringify(secret)).not.toContain('sk-shouldnotleak')
    expect(fake.calls).toEqual([])

    const tainted = await kill.run({ app: 'Notes', tainted: true }, live('taint'))
    expect(tainted.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).toEqual([])

    const refused = await kill.run({ app: 'Notes' }, live('no', null))
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatchObject({ code: 'E_DENIED', required_tier: 3 })
    expect(fake.calls).not.toContain('apps.kill')

    const lowGrant = await kill.run({ app: 'Notes' }, live('low', testGrant({ tier: 2, method: 'notify' })))
    expect(lowGrant.error).toMatchObject({ code: 'E_DENIED', required_tier: 3 })
    const voiced = await kill.run({ app: 'Notes' }, live('voice', testGrant({ method: 'voice' })))
    expect(voiced.error).toMatchObject({ code: 'E_DENIED', required_tier: 3 })
    expect(fake.calls).not.toContain('apps.kill')

    const asString = await kill.run({ app: 'Notes', confirmed: true }, live('string'))
    expect(asString.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).not.toContain('apps.kill')

    const lowered = await kill.run({ app: 'Notes', tier: 0 }, live('tier'))
    expect(lowered.error?.code).toBe('E_UNSUPPORTED')
    expect(kill.tier).toBe(3)
    expect(fake.calls).not.toContain('apps.kill')

    const previewed = await kill.run({ app: 'Notes' }, dry('preview'))
    expect(previewed.ok).toBe(true)
    expect(previewed.dry_run).toBe(true)
    expect(previewed.before).toMatchObject({ app: 'Notes', running: true })
    expect(previewed.after).toMatchObject({ app: 'Notes', running: false })
    expect(previewed).toMatchObject({ required_tier: 3, required_triggers: [] })
    expect(previewed.undo_handle).toBeNull()
    expect(previewed.undo_unavailable_reason).toBe('SIGKILL cannot be undone')
    expect(fake.calls).not.toContain('apps.kill')

    const killed = await kill.run({ app: 'Notes' }, live('yes'))
    expect(killed.ok).toBe(true)
    expect(killed.dry_run).toBe(false)
    expect(killed.before).toMatchObject({ app: 'Notes', running: true })
    expect(killed.after).toMatchObject({ app: 'Notes', running: false, pid: null })
    expect(killed.undo_handle).toBeNull()
    expect(killed.undo_unavailable_reason).toBe('SIGKILL cannot be undone')
    expect(fake.isRunning('Notes')).toBe(false)
    expect(fake.calls.filter((method) => method === 'apps.kill')).toEqual(['apps.kill'])
    expect(kill.tier).toBe(3)

    await kill.run({ app: 'Notes' }, live('yes'))
    expect(fake.calls.filter((method) => method === 'apps.kill')).toEqual(['apps.kill'])
  })

  it('KILL does not confirm a lied postcondition', async () => {
    fake.install('Notes', true)
    fake.lie.add('apps.kill')
    const result = await byId('native.app.kill').run({ app: 'Notes' }, live('lie'))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_TIMEOUT')
    expect(fake.isRunning('Notes')).toBe(true)
  })

  it('launch and SIGTERM do not send SIGKILL', async () => {
    fake.install('Notes')
    const launch = byId('native.app.launch_quit')
    expect(launch.tier).toBe(1)
    expect(launch.dry_run).toBe(true)
    const previewed = await launch.run({ action: 'launch', app: 'Notes' }, dry())
    expect(previewed.ok).toBe(true)
    expect(previewed.dry_run).toBe(true)
    expect(previewed.before).toMatchObject({ running: false })
    expect(previewed.after).toMatchObject({ running: true })
    expect(fake.calls).not.toContain('apps.launch')
    expect(fake.isRunning('Notes')).toBe(false)

    const started = await launch.run({ action: 'launch', app: 'Notes' }, live('start'))
    expect(started.ok).toBe(true)
    expect(typeof started.undo_handle).toBe('string')
    expect(fake.isRunning('Notes')).toBe(true)
    expect(fake.calls).not.toContain('apps.kill')

    await launch.run({ action: 'launch', app: 'Notes' }, live('start'))
    expect(fake.calls.filter((method) => method === 'apps.launch')).toEqual(['apps.launch'])

    const stopped = await launch.run({ undo_handle: started.undo_handle }, live('undo-start'))
    expect(stopped.ok).toBe(true)
    expect(fake.isRunning('Notes')).toBe(false)
    expect(fake.calls).toContain('apps.term')
    expect(fake.calls).not.toContain('apps.kill')

    const killed = await launch.run({ action: 'kill', app: 'Notes' }, live('no-kill'))
    expect(killed.error?.code).toBe('E_UNSUPPORTED')
    expect(JSON.stringify(killed)).not.toContain('kill')
    expect(fake.calls).not.toContain('apps.kill')
  })

  it('a launch that the helper does not confirm is E_TIMEOUT', async () => {
    fake.install('Notes')
    fake.lie.add('apps.launch')
    const result = await byId('native.app.launch_quit').run({ action: 'launch', app: 'Notes' }, live('lie-launch'))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_TIMEOUT')
    expect(fake.isRunning('Notes')).toBe(false)
  })

  it('launch fails when the application is not installed', async () => {
    const result = await byId('native.app.launch_quit').run({ action: 'launch', app: 'Missing' }, live('missing'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the application is not installed' })
    expect(fake.calls).not.toContain('apps.launch')
  })

  it('a denied launch does not echo a secret', async () => {
    fake.install('Notes')
    fake.deny.add('apps.launch')
    fake.denyText = 'denied sk-shouldnotleak now'
    const result = await byId('native.app.launch_quit').run({ action: 'launch', app: 'Notes' }, live('deny'))
    expect(result.error?.code).toBe('E_DENIED')
    expect(JSON.stringify(result)).not.toContain('sk-shouldnotleak')
  })

  it('an aborted launch does not call the helper', async () => {
    fake.install('Notes')
    const signal = AbortSignal.abort()
    const result = await byId('native.app.launch_quit').run(
      { action: 'launch', app: 'Notes' },
      { dryRun: false, idempotencyKey: 'abort', signal },
    )
    expect(result.error?.code).toBe('E_TIMEOUT')
    expect(fake.calls).toEqual([])
  })

  it('the same idempotency key cannot change arguments', async () => {
    fake.install('Notes')
    const launch = byId('native.app.launch_quit')
    await launch.run({ action: 'launch', app: 'Notes' }, live('same'))
    const conflict = await launch.run({ action: 'term', app: 'Notes' }, live('same'))
    expect(conflict.error?.explanation).toBe('idempotency key was already used with different arguments')
    expect(fake.calls).not.toContain('apps.term')
    expect(fake.isRunning('Notes')).toBe(true)
  })

  it('a disconnected bridge does not launch an application', async () => {
    // No helper configured, whatever the ambient env says (the Linux container exports one).
    vi.stubEnv('OMNIS_NATIVE_HELPER', undefined)
    vi.stubEnv('OMNIS_MACOS_HELPER', undefined)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    bindAppsBridge(null)
    const result = await byId('native.app.launch_quit').run({ action: 'launch', app: 'Notes' }, live('none'))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'the helper does not implement that method',
    })
  })

  it('tiling math has unit tests', () => {
    const left = tileRect(oddScreen, 'left')
    const right = tileRect(oddScreen, 'right')
    expect(left).toEqual({ x: -100, y: 0, width: 50, height: 80 })
    expect(right).toEqual({ x: -50, y: 0, width: 51, height: 80 })
    expect((left?.width ?? 0) + (right?.width ?? 0)).toBe(oddScreen.width)

    const thirds = (['left_third', 'center_third', 'right_third'] as const).map((preset) => tileRect({ x: 0, y: 0, width: 100, height: 40 }, preset))
    expect(thirds.map((rect) => rect?.width)).toEqual([33, 33, 34])
    expect(thirds.reduce((sum, rect) => sum + (rect?.width ?? 0), 0)).toBe(100)
    expect(thirds[0]?.x).toBe(0)
    expect(thirds[1]?.x).toBe(33)
    expect(thirds[2]?.x).toBe(66)

    const box = { x: 0, y: 0, width: 11, height: 11 }
    const quads = (['top_left', 'top_right', 'bottom_left', 'bottom_right'] as const).map((preset) => tileRect(box, preset))
    expect(quads.every((rect) => rect !== undefined)).toBe(true)
    const area = quads.reduce((sum, rect) => sum + (rect ? rect.width * rect.height : 0), 0)
    expect(area).toBe(11 * 11)

    expect(tileRect(screen, 'full')).toEqual(screen)
    const two = tileRect({ x: 0, y: 0, width: 100, height: 10 }, 'left_two_thirds')
    const last = tileRect({ x: 0, y: 0, width: 100, height: 10 }, 'right_third')
    expect((two?.width ?? 0) + (last?.width ?? 0)).toBe(100)
    expect(two?.x).toBe(0)
    expect(last?.x).toBe(two?.width)
    expect(tileRect({ x: 0, y: 0, width: 1, height: 10 }, 'left')).toBeUndefined()
  })

  it('tile dry_run does not move the window and apply can be undone', async () => {
    const tile = byId('native.window.tile')
    expect(tile.tier).toBe(1)
    expect(tile.rungs).toEqual(['T4'])
    expect(tile.dry_run).toBe(true)
    const original = { x: 10, y: 20, width: 300, height: 200 }
    fake.addWindow('Notes', 'w1', original)
    const previewed = await tile.run({ window_id: 'w1', preset: 'left', screen }, dry())
    expect(previewed.ok).toBe(true)
    expect(previewed.dry_run).toBe(true)
    expect(previewed.after).toMatchObject({ frame: tileRect(screen, 'left') })
    expect(fake.calls).not.toContain('windows.set_frame')
    expect(fake.window('w1')?.frame).toEqual(original)

    const moved = await tile.run({ window_id: 'w1', preset: 'left', screen }, live('move'))
    expect(moved.ok).toBe(true)
    expect(moved.undo_handle).toEqual(expect.any(String))
    expect(fake.window('w1')?.frame).toEqual(tileRect(screen, 'left'))

    const undone = await tile.run({ undo_handle: moved.undo_handle }, live('unmove'))
    expect(undone.ok).toBe(true)
    expect(fake.window('w1')?.frame).toEqual(original)
  })

  it('tile fails when the window does not exist', async () => {
    const result = await byId('native.window.tile').run({ window_id: 'missing', frame: { x: 1, y: 2, width: 3, height: 4 } }, live('gone'))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.calls).not.toContain('windows.set_frame')
    expect(JSON.stringify(result)).not.toContain('file_body')
  })

  it('focus can be undone and a denial does not echo a secret', async () => {
    const focus = byId('native.window.focus')
    expect(focus.tier).toBe(1)
    expect(focus.dry_run).toBe(true)
    expect(focus.rungs).toEqual(['T0', 'T4'])
    fake.addWindow('Notes', 'w1', { x: 0, y: 0, width: 100, height: 100 }, true)
    fake.addWindow('Code', 'w2', { x: 50, y: 50, width: 80, height: 80 })
    const previewed = await focus.run({ action: 'focus', window_id: 'w2' }, dry())
    expect(previewed.dry_run).toBe(true)
    expect(previewed.after).toMatchObject({ window_id: 'w2', focused: true })
    expect(fake.window('w2')?.focused).toBe(false)

    const moved = await focus.run({ action: 'focus', window_id: 'w2' }, live('focus'))
    expect(moved.ok).toBe(true)
    expect(fake.window('w2')?.focused).toBe(true)
    expect(fake.window('w1')?.focused).toBe(false)
    const undone = await focus.run({ undo_handle: moved.undo_handle }, live('blur'))
    expect(undone.ok).toBe(true)
    expect(fake.window('w1')?.focused).toBe(true)

    fake.deny.add('windows.focus')
    fake.denyText = 'denied sk-shouldnotleak now'
    const denied = await focus.run({ action: 'minimize', window_id: 'w2' }, live('deny-focus'))
    expect(denied.error?.code).toBe('E_DENIED')
    expect(JSON.stringify(denied)).not.toContain('sk-shouldnotleak')
    expect(fake.window('w2')?.minimized).toBe(false)
  })

  it('minimize others stops after a partial failure and undo restores the windows that changed', async () => {
    fake.addWindow('Notes', 'keep')
    fake.addWindow('Code', 'a')
    fake.addWindow('Mail', 'b')
    fake.denyWindow.add('b')
    const focus = byId('native.window.focus')
    const result = await focus.run({ action: 'minimize_others', window_id: 'keep' }, live('partial'))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.undo_handle).toEqual(expect.any(String))
    expect(fake.window('a')?.minimized).toBe(true)
    expect(fake.window('b')?.minimized).toBe(false)
    expect(fake.window('keep')?.minimized).toBe(false)
    const undone = await focus.run({ undo_handle: result.undo_handle }, live('partial-undo'))
    expect(undone.ok).toBe(true)
    expect(fake.window('a')?.minimized).toBe(false)
  })

  it('virtual-desktop capability returns a documented limitation', async () => {
    const cases: Array<{ id: string; args: unknown }> = [
      { id: 'native.space.list', args: {} },
      { id: 'native.space.create', args: {} },
      { id: 'native.space.delete', args: { desktop_id: 'desk-2' } },
      { id: 'native.space.label', args: { desktop_id: 'desk-2', label: 'Focus' } },
      { id: 'native.space.switch', args: { desktop_id: 'desk-2' } },
      { id: 'native.space.move_window', args: { window_id: 'w1', desktop_id: 'desk-2' } },
    ]
    for (const item of cases) {
      const tool = byId(item.id)
      expect(tool.rungs).toEqual(['T4'])
      expect(tool.rungs).not.toContain('T5')
      expect(tool.dry_run).toBe(true)
      const previewed = await tool.run(item.args, dry(item.id))
      expect(previewed.ok).toBe(false)
      expect(previewed.error).toEqual({ code: 'E_UNSUPPORTED', explanation: VIRTUAL_DESKTOP_LIMIT })
      const applied = await tool.run(item.args, live(item.id))
      expect(applied.ok).toBe(false)
      expect(applied.error).toEqual({ code: 'E_UNSUPPORTED', explanation: VIRTUAL_DESKTOP_LIMIT })
      expect(applied.undo_handle).toBeNull()
      expect(applied.undo_unavailable_reason?.length).toBeGreaterThan(0)
    }
    expect(fake.calls).toEqual([])
    const leaked = await byId('native.space.label').run(
      { desktop_id: 'desk-2', label: 'sk-shouldnotleak' },
      live('space-secret'),
    )
    expect(JSON.stringify(leaked)).not.toContain('sk-shouldnotleak')
  })

  it('registers app capabilities without lowering a tier', () => {
    const ids = createNativeOsRegistry().tools.map((tool) => tool.id)
    expect(ids).toContain('native.app.kill')
    expect(createNativeOsRegistry().tools.find((tool) => tool.id === 'native.app.kill')?.tier).toBe(3)
    for (const tool of appTools) {
      expect(tool.dry_run).toBe(true)
      expect(tool.idempotency_key).toBe(tool.id)
      expect(tool.rungs).not.toContain('T5')
      for (const rule of tool.tier_escalation) expect(rule.raise_to).toBeGreaterThan(tool.tier)
    }
  })

  it('a file body argument is rejected and not echoed', async () => {
    fake.install('Notes', true)
    const result = await byId('native.app.kill').run(
      { app: 'Notes', file_body: 'SECRETFILEBODY' },
      live('body'),
    )
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(JSON.stringify(result)).not.toContain('SECRETFILEBODY')
    expect(fake.calls).not.toContain('apps.kill')
  })
})
