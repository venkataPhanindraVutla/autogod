import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { spawnHelper, type HelperSession, type HelperToolResult } from '../bridge.js'
import { appTools, resetAppsForTests } from './apps.js'
import { resetUtilities, utilCalendar, utilClipboard, utilNotify } from './utilities.js'

/**
 * T-106 lane L3. Compiles the real helper with a temporary copy of Bridge.swift that has the two
 * dispatch hooks applied (the integrator owns the real switch) and drives every apps, windows and
 * utilities method through OMNIS_APPS_FIXTURE / OMNIS_UTILITIES_FIXTURE. No app is launched,
 * quit or killed, no window moves, and the real calendar and clipboard are never read.
 */
const helperRoot = path.resolve(import.meta.dirname, '../../../helpers/macos-swift')
const HOOK =
  '    default:\n' +
  '      if let owned = appsDispatch(method: method, params: params, dryRun: dryRun) { return owned }\n' +
  '      if let owned = utilitiesDispatch(method: method, params: params, dryRun: dryRun) { return owned }\n'

let work: string
let binary: string

const appsFixture = {
  accessibility: 'granted',
  apps: [
    { name: 'Notes', bundle_id: 'com.apple.Notes', installed: true, running: true, pid: 321 },
    { name: 'Calc', bundle_id: 'com.apple.calculator', installed: true, running: false, pid: null },
    { name: 'Ghost', bundle_id: 'com.example.ghost', installed: true, running: true, pid: null },
    { name: 'Launchd', bundle_id: 'com.example.launchd', installed: true, running: true, pid: 1 },
  ],
  windows: [
    { id: '321:1', app: 'Notes', frame: { x: 0, y: 25, width: 800, height: 600 }, minimized: false, fullscreen: false, maximized: false },
    { id: '321:2', app: 'Notes', frame: { x: 50, y: 50, width: 400, height: 300 }, minimized: false, fullscreen: false, maximized: false },
  ],
  focused_id: '321:1',
}

const utilitiesFixture = {
  permissions: { calendar: 'granted', reminders: 'denied', pasteboard: 'granted', notifications: 'granted' },
  items: [
    { id: 'EV-1', store: 'event', title: 'Standup', start: '2030-01-02T09:00:00Z', end: '2030-01-02T09:15:00Z', location: 'Room 1' },
    { id: 'RM-1', store: 'reminder', title: 'Pay rent', start: '2030-01-03T09:00:00Z' },
  ],
  pasteboard: { types: ['public.utf8-plain-text'], text: 'hello', source: 'com.example.editor' },
  focus: { installed: true, enabled: false, readable: true },
}

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t106-l3-'))
  const original = readFileSync(path.join(helperRoot, 'Sources/Bridge.swift'), 'utf8')
  const marker = '    default:\n'
  const at = original.indexOf(`${marker}      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")`)
  if (at < 0) throw new Error('Bridge.swift dispatch default not found')
  const patched = original.slice(0, at) + HOOK + original.slice(at + marker.length)
  const bridge = path.join(work, 'Bridge.swift')
  writeFileSync(bridge, patched)
  binary = path.join(work, 'omnis-macos-helper')
  const sources = ['JSON.swift', 'Permissions.swift', 'Apps.swift', 'Utilities.swift', 'Main.swift'].map((name) =>
    path.join(helperRoot, 'Sources', name),
  )
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-o', binary, bridge, ...sources], { cwd: helperRoot, stdio: 'pipe' })
}, 240_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

afterEach(() => {
  resetAppsForTests()
  resetUtilities()
  delete process.env.OMNIS_MACOS_HELPER
  delete process.env.OMNIS_APPS_FIXTURE
  delete process.env.OMNIS_UTILITIES_FIXTURE
})

function fixtureFile(name: string, value: unknown): string {
  const file = path.join(work, `${name}-${Math.random().toString(16).slice(2)}.json`)
  writeFileSync(file, JSON.stringify(value))
  return file
}

async function withHelper(
  env: Record<string, string>,
  body: (call: (method: string, params?: Record<string, string>, dry?: boolean) => Promise<HelperToolResult>) => Promise<void>,
): Promise<void> {
  const session: HelperSession = spawnHelper({ binary, cwd: work, env, timeoutMs: 60_000 })
  let n = 0
  try {
    await body((method, params, dry) => {
      n += 1
      return session.call({ id: `c${n}`, method, ...(params ? { params } : {}), ...(dry === undefined ? {} : { dry_run: dry }) })
    })
  } finally {
    session.close()
  }
}

const apps = () => ({ OMNIS_APPS_FIXTURE: fixtureFile('apps', appsFixture) })
const utils = () => ({ OMNIS_UTILITIES_FIXTURE: fixtureFile('utils', utilitiesFixture) })

describe('T-106 L3 apps and windows helper', () => {
  it('apps.inspect reports installed, running, pid and windows', async () => {
    await withHelper(apps(), async (call) => {
      const notes = await call('apps.inspect', { app: 'Notes' })
      expect(notes.ok).toBe(true)
      expect(notes.after).toMatchObject({ installed: true, running: true, pid: 321 })
      expect((notes.after as { windows: unknown[] }).windows).toHaveLength(2)
      const missing = await call('apps.inspect', { app: 'Nothing Here' })
      expect(missing.after).toEqual({ installed: false, running: false, pid: null, windows: [] })
      const bad = await call('apps.inspect', { app: '../etc' })
      expect(bad.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('apps.launch starts a stopped app and reads it back; dry_run does not', async () => {
    await withHelper(apps(), async (call) => {
      const planned = await call('apps.launch', { app: 'Calc' }, true)
      expect(planned.ok).toBe(true)
      expect((await call('apps.inspect', { app: 'Calc' })).after).toMatchObject({ running: false, pid: null })
      const done = await call('apps.launch', { app: 'Calc' })
      expect(done.ok).toBe(true)
      expect(done.after).toMatchObject({ running: true })
      expect((done.after as { pid: number }).pid).toBeGreaterThan(1)
      const missing = await call('apps.launch', { app: 'Nothing Here' })
      expect(missing.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the application is not installed' })
    })
  })

  it('apps.term quits a running app and reads it back; dry_run does not', async () => {
    await withHelper(apps(), async (call) => {
      await call('apps.term', { app: 'Notes' }, true)
      expect((await call('apps.inspect', { app: 'Notes' })).after).toMatchObject({ running: true })
      const done = await call('apps.term', { app: 'Notes' })
      expect(done.after).toMatchObject({ running: false, pid: null, windows: [] })
    })
  })

  it('apps.kill reads back, honours dry_run, and refuses pid 1 and unattributed processes', async () => {
    await withHelper(apps(), async (call) => {
      const planned = await call('apps.kill', { app: 'Notes' }, true)
      expect(planned.ok).toBe(true)
      expect((await call('apps.inspect', { app: 'Notes' })).after).toMatchObject({ running: true })
      const init = await call('apps.kill', { app: 'Launchd' })
      expect(init.error?.code).toBe('E_DENIED')
      const ghost = await call('apps.kill', { app: 'Ghost' })
      expect(ghost.error?.code).toBe('E_DENIED')
      expect((await call('apps.inspect', { app: 'Launchd' })).after).toMatchObject({ running: true, pid: 1 })
      const done = await call('apps.kill', { app: 'Notes' })
      expect(done.ok).toBe(true)
      expect(done.after).toMatchObject({ running: false, pid: null })
    })
  })

  it('windows.list and windows.inspect read frames and focus', async () => {
    await withHelper(apps(), async (call) => {
      const list = await call('windows.list')
      expect(list.ok).toBe(true)
      const after = list.after as { windows: Array<{ id: string }>; focused_id: string }
      expect(after.windows.map((w) => w.id)).toEqual(['321:1', '321:2'])
      expect(after.focused_id).toBe('321:1')
      const one = await call('windows.inspect', { window_id: '321:2' })
      expect((one.after as { window: { frame: unknown } }).window.frame).toEqual({ x: 50, y: 50, width: 400, height: 300 })
      const gone = await call('windows.inspect', { window_id: '9:9' })
      expect(gone.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the window does not exist' })
    })
  })

  it('windows.set_frame moves a window from a read; dry_run leaves it alone', async () => {
    await withHelper(apps(), async (call) => {
      const params = { window_id: '321:2', x: '10', y: '20', width: '500', height: '400', minimized: 'false', fullscreen: 'false', maximized: 'false', focused: 'false' }
      const planned = await call('windows.set_frame', params, true)
      expect(planned.ok).toBe(true)
      const untouched = await call('windows.inspect', { window_id: '321:2' })
      expect((untouched.after as { window: { frame: unknown } }).window.frame).toEqual({ x: 50, y: 50, width: 400, height: 300 })
      const done = await call('windows.set_frame', params)
      expect(done.after).toMatchObject({ id: '321:2', frame: { x: 10, y: 20, width: 500, height: 400 } })
      const bad = await call('windows.set_frame', { ...params, width: '0' })
      expect(bad.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('windows.focus focuses, minimizes, restores, maximizes and goes fullscreen', async () => {
    await withHelper(apps(), async (call) => {
      const dryFocus = await call('windows.focus', { window_id: '321:2', action: 'focus' }, true)
      expect(dryFocus.ok).toBe(true)
      expect(((await call('windows.list')).after as { focused_id: string }).focused_id).toBe('321:1')
      const focused = await call('windows.focus', { window_id: '321:2', action: 'focus' })
      expect(focused.after).toMatchObject({ id: '321:2', focused: true })
      const minimized = await call('windows.focus', { window_id: '321:2', action: 'minimize' })
      expect(minimized.after).toMatchObject({ minimized: true, focused: false })
      const restored = await call('windows.focus', { window_id: '321:2', action: 'restore' })
      expect(restored.after).toMatchObject({ minimized: false, maximized: false })
      const screen = { x: '0', y: '25', width: '1920', height: '1055' }
      const maximized = await call('windows.focus', { window_id: '321:2', action: 'maximize', ...screen })
      expect(maximized.after).toMatchObject({ maximized: true, frame: { x: 0, y: 25, width: 1920, height: 1055 } })
      const full = await call('windows.focus', { window_id: '321:2', action: 'fullscreen', ...screen })
      expect(full.after).toMatchObject({ fullscreen: true, maximized: false })
      const bad = await call('windows.focus', { window_id: '321:2', action: 'spin' })
      expect(bad.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('window methods return E_DENIED naming Accessibility when it is not granted', async () => {
    const file = fixtureFile('apps-denied', { ...appsFixture, accessibility: 'denied' })
    await withHelper({ OMNIS_APPS_FIXTURE: file }, async (call) => {
      const list = await call('windows.list')
      expect(list.error).toEqual({ code: 'E_DENIED', explanation: 'Accessibility is denied' })
      const focus = await call('windows.focus', { window_id: '321:1', action: 'focus' })
      expect(focus.error?.code).toBe('E_DENIED')
    })
  })

  it('an unreadable fixture is E_UNSUPPORTED', async () => {
    await withHelper({ OMNIS_APPS_FIXTURE: path.join(work, 'missing.json') }, async (call) => {
      expect((await call('apps.inspect', { app: 'Notes' })).error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('apps group still returns E_UNSUPPORTED when OMNIS_MACOS_HELPER is unset', async () => {
    delete process.env.OMNIS_MACOS_HELPER
    const launch = appTools.find((tool) => tool.id === 'native.app.launch_quit')
    const result = await launch?.run({ action: 'launch', app: 'Notes' }, { dryRun: false, idempotencyKey: 'unset', signal: undefined })
    expect(result?.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the helper does not implement that method' })
  })

  it('apps tools reach the live helper session when OMNIS_MACOS_HELPER is set', async () => {
    process.env.OMNIS_MACOS_HELPER = binary
    process.env.OMNIS_APPS_FIXTURE = apps().OMNIS_APPS_FIXTURE
    const launch = appTools.find((tool) => tool.id === 'native.app.launch_quit')
    const result = await launch?.run({ action: 'launch', app: 'Calc' }, { dryRun: false, idempotencyKey: 'live-calc', signal: undefined })
    expect(result?.ok).toBe(true)
    expect(result?.after).toMatchObject({ app: 'Calc', running: true })
  }, 60_000)
})

describe('T-106 L3 utilities helper', () => {
  const event = { store: 'event', title: 'Lunch', start: '2030-02-01T12:00:00Z', end: '2030-02-01T13:00:00Z', location: 'Cafe' }

  it('utilities.calendar.query returns events and reminders in range', async () => {
    await withHelper(utils(), async (call) => {
      const found = await call('utilities.calendar.query', { store: 'event', start: '2030-01-02T00:00:00Z', end: '2030-01-03T00:00:00Z' })
      expect((found.after as { events: Array<{ id: string }> }).events.map((e) => e.id)).toEqual(['EV-1'])
      const empty = await call('utilities.calendar.query', { store: 'event', start: '2031-01-01T00:00:00Z', end: '2031-01-02T00:00:00Z' })
      expect((empty.after as { events: unknown[] }).events).toEqual([])
      const denied = await call('utilities.calendar.query', { store: 'reminder', start: '2030-01-01T00:00:00Z', end: '2030-02-01T00:00:00Z' })
      expect(denied.error).toEqual({ code: 'E_DENIED', explanation: 'Reminders access is denied' })
    })
  })

  it('utilities.calendar.create reads the item back; dry_run changes nothing; attendees are refused', async () => {
    await withHelper(utils(), async (call) => {
      const q = { store: 'event', start: '2030-02-01T00:00:00Z', end: '2030-02-02T00:00:00Z' }
      await call('utilities.calendar.create', event, true)
      expect(((await call('utilities.calendar.query', q)).after as { events: unknown[] }).events).toHaveLength(0)
      const made = await call('utilities.calendar.create', event)
      expect(made.ok).toBe(true)
      expect(made.after).toMatchObject({ title: 'Lunch', start: '2030-02-01T12:00:00Z', location: 'Cafe' })
      expect(((await call('utilities.calendar.query', q)).after as { events: unknown[] }).events).toHaveLength(1)
      const withGuests = await call('utilities.calendar.create', { ...event, recipients: 'a@example.com' })
      expect(withGuests.error?.code).toBe('E_UNSUPPORTED')
      const badDate = await call('utilities.calendar.create', { ...event, start: 'tomorrow' })
      expect(badDate.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('utilities.calendar.update returns before and after from reads; dry_run changes nothing', async () => {
    await withHelper(utils(), async (call) => {
      await call('utilities.calendar.update', { store: 'event', id: 'EV-1', title: 'Moved' }, true)
      expect((await call('utilities.calendar.update', { store: 'event', id: 'EV-1', location: 'Room 1' })).after).toMatchObject({ title: 'Standup' })
      const done = await call('utilities.calendar.update', { store: 'event', id: 'EV-1', title: 'Moved' })
      expect(done.before).toMatchObject({ title: 'Standup', id: 'EV-1' })
      expect(done.after).toMatchObject({ title: 'Moved', id: 'EV-1' })
      const missing = await call('utilities.calendar.update', { store: 'event', id: 'NOPE', title: 'x' })
      expect(missing.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('utilities.calendar.remove deletes and confirms by a second read; dry_run does not', async () => {
    await withHelper(utils(), async (call) => {
      await call('utilities.calendar.remove', { store: 'event', id: 'EV-1' }, true)
      expect((await call('utilities.calendar.update', { store: 'event', id: 'EV-1', location: 'Room 1' })).ok).toBe(true)
      const done = await call('utilities.calendar.remove', { store: 'event', id: 'EV-1' })
      expect(done.after).toEqual({ id: 'EV-1', store: 'event', removed: true })
      expect((await call('utilities.calendar.remove', { store: 'event', id: 'EV-1' })).error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('utilities.clipboard.read returns text and skips concealed content', async () => {
    await withHelper(utils(), async (call) => {
      const read = await call('utilities.clipboard.read')
      expect(read.after).toMatchObject({ text: 'hello', concealed: false, byte_length: 5 })
    })
    const secret = fixtureFile('clip-secret', {
      ...utilitiesFixture,
      pasteboard: { types: ['public.utf8-plain-text', 'org.nspasteboard.TransientType'], text: 'sk-shouldnotleak', source: '' },
    })
    await withHelper({ OMNIS_UTILITIES_FIXTURE: secret }, async (call) => {
      const read = await call('utilities.clipboard.read')
      expect(read.after).toMatchObject({ text: '', concealed: true })
      expect(JSON.stringify(read)).not.toContain('sk-shouldnotleak')
    })
  })

  it('utilities.clipboard.write reads back; dry_run does not write; denied is E_DENIED', async () => {
    await withHelper(utils(), async (call) => {
      await call('utilities.clipboard.write', { text: 'changed' }, true)
      expect((await call('utilities.clipboard.read')).after).toMatchObject({ text: 'hello' })
      const done = await call('utilities.clipboard.write', { text: 'changed' })
      expect(done.ok).toBe(true)
      expect(done.after).toMatchObject({ text: 'changed', byte_length: 7 })
    })
    const denied = fixtureFile('clip-denied', { ...utilitiesFixture, permissions: { pasteboard: 'denied' } })
    await withHelper({ OMNIS_UTILITIES_FIXTURE: denied }, async (call) => {
      expect((await call('utilities.clipboard.write', { text: 'x' })).error).toEqual({ code: 'E_DENIED', explanation: 'Clipboard access is denied' })
    })
  })

  it('utilities.notify.post delivers, utilities.notify.list shows what was posted', async () => {
    await withHelper(utils(), async (call) => {
      const planned = await call('utilities.notify.post', { title: 'Hi', body: 'There' }, true)
      expect(planned.after).toMatchObject({ delivered: false })
      expect(((await call('utilities.notify.list')).after as { items: unknown[] }).items).toEqual([])
      const posted = await call('utilities.notify.post', { title: 'Hi', body: 'There' })
      expect(posted.after).toEqual({ delivered: true })
      expect(((await call('utilities.notify.list')).after as { items: unknown[] }).items).toEqual([{ id: 'n-1', title: 'Hi' }])
    })
    const denied = fixtureFile('notify-denied', { ...utilitiesFixture, permissions: { notifications: 'denied' } })
    await withHelper({ OMNIS_UTILITIES_FIXTURE: denied }, async (call) => {
      expect((await call('utilities.notify.post', { title: 'a', body: 'b' })).error?.explanation).toBe('Notification access is denied')
    })
  })

  it('utilities.notify.focus runs the shortcut and reports the read-back state', async () => {
    await withHelper(utils(), async (call) => {
      const planned = await call('utilities.notify.focus', { enabled: 'true', shortcut: 'Omnis Focus' }, true)
      expect(planned.ok).toBe(true)
      const on = await call('utilities.notify.focus', { enabled: 'true', shortcut: 'Omnis Focus' })
      expect(on.after).toEqual({ enabled: true })
      const off = await call('utilities.notify.focus', { enabled: 'false', shortcut: 'Omnis Focus' })
      expect(off.after).toEqual({ enabled: false })
    })
    const missing = fixtureFile('focus-missing', { ...utilitiesFixture, focus: { installed: false } })
    await withHelper({ OMNIS_UTILITIES_FIXTURE: missing }, async (call) => {
      const result = await call('utilities.notify.focus', { enabled: 'true', shortcut: 'Omnis Focus' })
      expect(result.error).toEqual({
        code: 'E_UNSUPPORTED',
        explanation: 'Focus has no public toggle API; the Omnis Focus shortcut is not installed',
      })
    })
    const blind = fixtureFile('focus-blind', { ...utilitiesFixture, focus: { installed: true, enabled: false, readable: false } })
    await withHelper({ OMNIS_UTILITIES_FIXTURE: blind }, async (call) => {
      const result = await call('utilities.notify.focus', { enabled: 'true', shortcut: 'Omnis Focus' })
      expect(result.error?.code).toBe('E_PARTIAL')
    })
  })

  it('utilities group still returns E_UNSUPPORTED when OMNIS_MACOS_HELPER is unset', async () => {
    delete process.env.OMNIS_MACOS_HELPER
    const result = await utilNotify.run({ action: 'list' }, { dryRun: false, idempotencyKey: undefined, signal: undefined })
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the helper does not implement that method' })
  })

  it('utilities tools reach the live helper session when OMNIS_MACOS_HELPER is set', async () => {
    process.env.OMNIS_MACOS_HELPER = binary
    process.env.OMNIS_UTILITIES_FIXTURE = utils().OMNIS_UTILITIES_FIXTURE
    const read = await utilClipboard.run({ action: 'read', state_dir: work }, { dryRun: false, idempotencyKey: undefined, signal: undefined })
    expect(read.ok).toBe(true)
    expect(read.after).toMatchObject({ kind: 'text', text: 'hello' })
    const query = await utilCalendar.run(
      { action: 'query', store: 'event', start: '2030-01-02T00:00:00Z', end: '2030-01-03T00:00:00Z' },
      { dryRun: false, idempotencyKey: undefined, signal: undefined },
    )
    expect(query.ok).toBe(true)
  }, 60_000)
})
