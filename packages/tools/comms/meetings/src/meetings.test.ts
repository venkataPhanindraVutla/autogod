import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CapabilitySchema, ToolResultSchema } from '@omnis/capability-spec'
import { createLogger, type ToolDefinition } from '@omnis/shared'
import { createMeetings, type Meetings } from './capabilities.js'
import { fakeAx, fakeHotkeys, fakeLock, fakeOpener, newApp, type FakeApp, type FakeLock } from './fakes.js'
import { createMemoryIdempotencyStore, createSqliteIdempotencyStore } from './idempotency.js'
import { parseMeetingLink } from './links.js'
import { PortUnavailableError, type AxPort, type IdempotencyStore } from './ports.js'

let app: FakeApp
let lock: FakeLock
let opener: ReturnType<typeof fakeOpener>
let meetings: Meetings
let lines: string[]
let dir: string

function build(over: { ax?: AxPort; store?: IdempotencyStore; owns?: boolean } = {}): Meetings {
  return createMeetings({
    ax: over.ax ?? fakeAx(app),
    hotkeys: fakeHotkeys(app),
    opener,
    inputLock: lock,
    browser: { ownsMeetTab: async () => over.owns ?? true },
    store: over.store ?? createMemoryIdempotencyStore(),
    logger: createLogger((l) => lines.push(l)),
    os: 'darwin',
    settleMs: 0,
    attempts: 2,
  })
}

beforeEach(() => {
  app = newApp()
  lock = fakeLock()
  opener = fakeOpener(app)
  lines = []
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-meetings-'))
  meetings = build()
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const tool = (id: string): ToolDefinition => meetings.tools.find((t) => t.id === id)!
const live = (key = 'k1') => ({ dryRun: false, idempotencyKey: key, signal: undefined })
const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }
const ZOOM = 'https://acme.zoom.us/j/12345678901?pwd=abc123'

describe('capability contract', () => {
  it('declares the five capabilities with valid metadata', () => {
    expect(meetings.tools.map((t) => t.id).sort()).toEqual([
      'comms.meeting.join',
      'comms.meeting.leave',
      'comms.meeting.share',
      'comms.meeting.state',
      'comms.meeting.stop_share',
      'comms.meeting.toggle',
    ])
    expect(tool('comms.meeting.toggle').tier_escalation).toEqual([{ trigger: 'media_capture_on', raise_to: 2 }])
    const tiers = Object.fromEntries(meetings.tools.map((t) => [t.id, t.tier]))
    expect(tiers).toMatchObject({
      'comms.meeting.join': 2,
      'comms.meeting.toggle': 1,
      'comms.meeting.share': 2,
      'comms.meeting.leave': 1,
      'comms.meeting.state': 0,
    })
    for (const t of meetings.tools) {
      expect(() =>
        CapabilitySchema.parse({ id: t.id, tier: t.tier, rungs: t.rungs, dry_run: t.dry_run, idempotency_key: t.idempotency_key, tier_escalation: t.tier_escalation }),
      ).not.toThrow()
      if (t.tier >= 1) expect(t.dry_run).toBe(true)
    }
  })
})

describe('link parsing', () => {
  it('maps Zoom to zoommtg, Teams to msteams, Meet to the browser URL', () => {
    expect(parseMeetingLink(ZOOM)).toMatchObject({ provider: 'zoom', openUrl: 'zoommtg://acme.zoom.us/join?action=join&confno=12345678901&pwd=abc123' })
    const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=%7b%7d'
    expect(parseMeetingLink(teams)).toMatchObject({ provider: 'teams' })
    expect(parseMeetingLink(teams)!.openUrl.startsWith('msteams://teams.microsoft.com/l/meetup-join/')).toBe(true)
    expect(parseMeetingLink('https://meet.google.com/abc-defg-hij?authuser=1')).toEqual({
      provider: 'meet',
      host: 'meet.google.com',
      openUrl: 'https://meet.google.com/abc-defg-hij',
    })
  })

  it.each([
    'http://zoom.us/j/12345678901',
    'https://zoom.us.evil.test/j/12345678901',
    'https://evilzoom.us/j/12345678901',
    'https://zoom.us@evil.test/j/12345678901',
    'https://zoom.us/j/12345678901?pwd=a;rm -rf',
    'https://teams.microsoft.com.evil.test/l/meetup-join/x',
    'https://meet.google.com/not-a-code',
    'zoommtg://zoom.us/join?confno=1',
    'file:///etc/passwd',
    'https://example.com/j/12345678901',
    'not a url',
  ])('rejects %s', (url) => {
    expect(parseMeetingLink(url)).toBeNull()
  })

  it('join returns E_DENIED for another host and opens nothing', async () => {
    const out = await tool('comms.meeting.join').run({ url: 'https://example.com/j/12345678901' }, live())
    expect(out.error?.code).toBe('E_DENIED')
    expect(opener.opened).toEqual([])
  })
})

describe('untrusted link confirmation', () => {
  it('join is tier 2 so the taint gate applies, and its output never echoes the link', async () => {
    // T-016 blocks any tainted argument on an effective tier >= 2 call until confirmed.
    expect(tool('comms.meeting.join').tier).toBe(2)
    const out = await tool('comms.meeting.join').run({ url: ZOOM }, dry)
    expect(JSON.stringify(out)).not.toContain('abc123')
    expect(opener.opened).toEqual([])
  })
})

describe('join', () => {
  beforeEach(() => {
    app.phase = 'closed'
    app.mic = true
    app.camera = true
  })

  it('opens the native link, turns mic and camera off, joins and reads in_call back', async () => {
    const out = await tool('comms.meeting.join').run({ url: ZOOM, display_name: 'Ada' }, live())
    expect(out.ok).toBe(true)
    expect(ToolResultSchema.safeParse(out).success).toBe(true)
    expect(opener.opened).toEqual(['zoommtg://acme.zoom.us/join?action=join&confno=12345678901&pwd=abc123'])
    expect(app).toMatchObject({ phase: 'call', mic: false, camera: false })
    expect(app.names).toEqual(['Ada'])
    expect(lock.acquired).toBe(1)
    expect(lines.join('\n')).not.toContain('abc123')
  })

  it('returns E_PARTIAL when the pre-join screen never appears', async () => {
    opener.open = async () => undefined
    const out = await tool('comms.meeting.join').run({ url: ZOOM }, live())
    expect(out.error?.code).toBe('E_PARTIAL')
  })

  it('returns E_PARTIAL when the mic state cannot be read before joining', async () => {
    app.garbledMic = true
    app.phase = 'closed'
    const out = await tool('comms.meeting.join').run({ url: ZOOM }, live())
    expect(out.error?.code).toBe('E_PARTIAL')
    expect(app.phase).not.toBe('call')
  })

  it('replays the first result for the same key and refuses the key with other arguments', async () => {
    const first = await tool('comms.meeting.join').run({ url: ZOOM }, live('j'))
    const again = await tool('comms.meeting.join').run({ url: ZOOM }, live('j'))
    expect(again).toEqual(first)
    expect(opener.opened).toHaveLength(1)
    const other = await tool('comms.meeting.join').run({ url: 'https://meet.google.com/abc-defg-hij' }, live('j'))
    expect(other.error?.code).toBe('E_DENIED')
  })

  it('opens exactly once when the daemon crashes after the link opened and before the checkpoint', async () => {
    const file = path.join(dir, 'meetings.sqlite')
    const real = createSqliteIdempotencyStore(file)
    const crashing: IdempotencyStore = {
      ...real,
      complete() {
        throw new Error('simulated crash before checkpoint')
      },
    }
    await expect(build({ store: crashing }).tools.find((t) => t.id === 'comms.meeting.join')!.run({ url: ZOOM }, live('crash'))).rejects.toThrow(/crash/)
    expect(opener.opened).toHaveLength(1)
    // New process, same database, same key.
    const resumed = build({ store: createSqliteIdempotencyStore(file) })
    const out = await resumed.tools.find((t) => t.id === 'comms.meeting.join')!.run({ url: ZOOM }, live('crash'))
    expect(opener.opened).toHaveLength(1)
    expect(out.ok).toBe(true)
  })

  it('does not reopen after a crash when the call is not confirmed, and says so', async () => {
    const file = path.join(dir, 'm2.sqlite')
    const real = createSqliteIdempotencyStore(file)
    const crashing: IdempotencyStore = { ...real, complete() { throw new Error('simulated crash') } }
    app.stuck = true // join is pressed but never lands
    await expect(build({ store: crashing }).tools.find((t) => t.id === 'comms.meeting.join')!.run({ url: ZOOM }, live('c2'))).rejects.toThrow()
    const out = await build({ store: createSqliteIdempotencyStore(file) }).tools.find((t) => t.id === 'comms.meeting.join')!.run({ url: ZOOM }, live('c2'))
    expect(out.error?.code).toBe('E_PARTIAL')
    expect(opener.opened).toHaveLength(1)
  })

  it('dry run previews provider and host only', async () => {
    const out = await tool('comms.meeting.join').run({ url: ZOOM }, dry)
    expect(out.after).toMatchObject({ provider: 'zoom', host: 'acme.zoom.us', mic: 'off', camera: 'off' })
    expect(opener.opened).toEqual([])
  })
})

describe('toggle', () => {
  const args = (device: 'mic' | 'camera', state: 'on' | 'off') => ({ provider: 'zoom', device, state })

  it('uses the documented hotkey first and reads the state back', async () => {
    const out = await tool('comms.meeting.toggle').run(args('mic', 'off'), live())
    expect(out).toMatchObject({ ok: true, before: { mic: true }, after: { mic: false } })
    expect(app.hotkeys).toEqual(['cmd+shift+a'])
    expect(app.pressed).toEqual([])
    expect(out.undo_handle).not.toBeNull()
  })

  it('falls back to the AX press when the hotkey did nothing', async () => {
    app.hotkeysWork = false
    const out = await tool('comms.meeting.toggle').run(args('camera', 'on'), live())
    expect(out.ok).toBe(true)
    expect(app.pressed).toEqual(['camera'])
    expect(app.camera).toBe(true)
  })

  it('returns E_TIMEOUT when the state never changes', async () => {
    app.hotkeysWork = false
    app.stuck = true
    const out = await tool('comms.meeting.toggle').run(args('mic', 'off'), live())
    expect(out.error?.code).toBe('E_TIMEOUT')
  })

  it('returns E_PARTIAL and presses nothing when the state is unreadable before', async () => {
    app.garbledMic = true
    const out = await tool('comms.meeting.toggle').run(args('mic', 'off'), live())
    expect(out.error?.code).toBe('E_PARTIAL')
    expect(app.hotkeys).toEqual([])
    expect(app.pressed).toEqual([])
  })

  it('returns E_PARTIAL when the state becomes unreadable after the action', async () => {
    const real = fakeAx(app)
    const ax: AxPort = { ...real, snapshot: async (a) => (app.hotkeys.length > 0 ? null : real.snapshot(a)) }
    const out = await build({ ax }).tools.find((t) => t.id === 'comms.meeting.toggle')!.run(args('mic', 'off'), live())
    expect(out.error?.code).toBe('E_PARTIAL')
    expect(app.pressed).toEqual([])
  })

  it('is a no-op when already in the requested state, and dry run changes nothing', async () => {
    const noop = await tool('comms.meeting.toggle').run(args('mic', 'on'), live())
    expect(noop.ok).toBe(true)
    expect(app.hotkeys).toEqual([])
    const preview = await tool('comms.meeting.toggle').run(args('mic', 'off'), dry)
    expect(preview).toMatchObject({ ok: true, dry_run: true, after: { mic: false } })
    expect(app.mic).toBe(true)
  })

  it('reverses the change with its undo handle', async () => {
    const out = await tool('comms.meeting.toggle').run(args('mic', 'off'), live())
    const undone = await meetings.undo(out.undo_handle!)
    expect(undone.ok).toBe(true)
    expect(app.mic).toBe(true)
  })

  it('refuses without an idempotency key and reports not-in-call as unsupported', async () => {
    expect((await tool('comms.meeting.toggle').run(args('mic', 'off'), { ...live(), idempotencyKey: undefined })).error?.code).toBe('E_DENIED')
    app.phase = 'prejoin'
    expect((await tool('comms.meeting.toggle').run(args('mic', 'off'), live('z'))).error?.code).toBe('E_UNSUPPORTED')
  })

  it('refuses Meet unless the agent browser owns the tab', async () => {
    const m = build({ owns: false })
    const out = await m.tools.find((t) => t.id === 'comms.meeting.toggle')!.run({ provider: 'meet', device: 'mic', state: 'off' }, live())
    expect(out.error?.code).toBe('E_UNSUPPORTED')
  })

  it('takes the input lock around the hotkey and fails with E_DENIED when it is held', async () => {
    await tool('comms.meeting.toggle').run(args('mic', 'off'), live('a'))
    expect(lock).toMatchObject({ acquired: 1, released: 1 })
    lock.held = true
    const out = await tool('comms.meeting.toggle').run(args('camera', 'on'), live('b'))
    expect(out.error?.code).toBe('E_DENIED')
    expect(app.camera).toBe(false)
  })
})

describe('state', () => {
  it('reports in_call, mic, camera and sharing from the real tree', async () => {
    app.sharing = true
    const out = await tool('comms.meeting.state').run({ provider: 'zoom' }, dry)
    expect(out).toMatchObject({ ok: true, after: { in_call: true, mic: true, camera: false, sharing: true } })
  })

  it('reports not in a call without guessing devices', async () => {
    app.phase = 'prejoin'
    const out = await tool('comms.meeting.state').run({ provider: 'zoom' }, dry)
    expect(out.after).toEqual({ in_call: false, mic: null, camera: null, sharing: false })
  })

  it('returns E_PARTIAL when the tree or a device is unreadable', async () => {
    app.unreadable = true
    expect((await tool('comms.meeting.state').run({ provider: 'zoom' }, dry)).error?.code).toBe('E_PARTIAL')
    app.unreadable = false
    app.garbledMic = true
    expect((await tool('comms.meeting.state').run({ provider: 'zoom' }, dry)).error?.code).toBe('E_PARTIAL')
  })

  it('answers E_UNSUPPORTED from an unwired port', async () => {
    const ax: AxPort = {
      snapshot: async () => {
        throw new PortUnavailableError('accessibility')
      },
      press: async () => undefined,
      setValue: async () => undefined,
    }
    const out = await build({ ax }).tools.find((t) => t.id === 'comms.meeting.state')!.run({ provider: 'zoom' }, dry)
    expect(out.error?.code).toBe('E_UNSUPPORTED')
  })
})

describe('leave', () => {
  it('presses leave and verifies the call controls are gone', async () => {
    const out = await tool('comms.meeting.leave').run({ provider: 'zoom' }, live())
    expect(out).toMatchObject({ ok: true, after: { in_call: false } })
    expect(app.phase).toBe('prejoin')
  })

  it('returns E_TIMEOUT when still in the call, E_PARTIAL when unreadable', async () => {
    app.stuck = true
    expect((await tool('comms.meeting.leave').run({ provider: 'zoom' }, live('a'))).error?.code).toBe('E_TIMEOUT')
    app.unreadable = true
    expect((await tool('comms.meeting.leave').run({ provider: 'zoom' }, live('b'))).error?.code).toBe('E_PARTIAL')
  })
})

describe('share', () => {
  const win = (extra: object = {}) => ({ provider: 'zoom', target: 'window', app: 'Notes', ...extra })

  it('takes the input lock, selects the window and verifies the sharing indicator', async () => {
    const out = await tool('comms.meeting.share').run(win(), live())
    expect(out).toMatchObject({ ok: true, after: { sharing: true, target: 'window', app: 'Notes' } })
    expect(lock).toMatchObject({ acquired: 1, released: 1 })
    expect(lock.checks).toBeGreaterThan(0)
    expect(app.pickedRef).toBe('pick:1')
    expect(app.sharing).toBe(true)
  })

  it('shares the screen', async () => {
    const out = await tool('comms.meeting.share').run({ provider: 'zoom', target: 'screen' }, live())
    expect(out.ok).toBe(true)
    expect(app.pickedRef).toBe('pick:0')
  })

  it('does not start when the input lock is held', async () => {
    lock.held = true
    const out = await tool('comms.meeting.share').run(win(), live())
    expect(out.error?.code).toBe('E_DENIED')
    expect(app.pressed).toEqual([])
  })

  it('stops and releases the lock when physical input takes control back', async () => {
    lock.yieldAfter = 0
    const out = await tool('comms.meeting.share').run(win(), live())
    expect(out.error?.code).toBe('E_DENIED')
    expect(lock.released).toBe(1)
    expect(app.pressed).toEqual([])
  })

  it('returns E_TIMEOUT when the indicator never appears and E_PARTIAL when it cannot be read', async () => {
    const real = fakeAx(app)
    const noIndicator: AxPort = {
      ...real,
      press: async (ref) => {
        await real.press(ref)
        if (ref === 'share-confirm') app.sharing = false
      },
    }
    const m = build({ ax: noIndicator })
    expect((await m.tools.find((t) => t.id === 'comms.meeting.share')!.run(win(), live('a'))).error?.code).toBe('E_TIMEOUT')
    const blind: AxPort = {
      ...real,
      snapshot: async (a) => (app.pressed.includes('share-confirm') ? null : real.snapshot(a)),
    }
    app = Object.assign(app, { pressed: [], picker: null, sharing: false })
    const out = await build({ ax: blind }).tools.find((t) => t.id === 'comms.meeting.share')!.run(win(), live('b'))
    expect(out.error?.code).toBe('E_PARTIAL')
  })

  it('refuses a window whose title matches a credential pattern, before pressing anything', async () => {
    const byArg = await tool('comms.meeting.share').run(win({ window_title: 'Vault - passwords.txt' }), live('a'))
    expect(byArg.error?.code).toBe('E_DENIED')
    expect(app.pressed).toEqual([])
    const byPicker = await tool('comms.meeting.share').run({ provider: 'zoom', target: 'window', app: 'Vault' }, live('b'))
    expect(byPicker.error?.code).toBe('E_DENIED')
    expect(app.pressed).not.toContain('pick:2')
    expect(app.sharing).toBe(false)
    expect(app.picker).toBeNull()
  })

  it('refuses an ambiguous window and an already-active share', async () => {
    app.pickerWindows = ['Notes - a', 'Notes - b']
    expect((await tool('comms.meeting.share').run(win(), live('a'))).error?.code).toBe('E_DENIED')
    app.picker = null
    app.sharing = true
    expect((await tool('comms.meeting.share').run(win(), live('b'))).error?.code).toBe('E_DENIED')
  })

  it('hands out comms.meeting.stop_share as the undo of a share and reads the indicator back', async () => {
    const out = await tool('comms.meeting.share').run(win(), live())
    expect(out.undo_handle).not.toBeNull()
    const undone = await meetings.undo(out.undo_handle!)
    expect(undone).toMatchObject({ ok: true, after: { sharing: false } })
    expect(app.sharing).toBe(false)
  })

  it('stop_share returns E_TIMEOUT when the indicator stays and E_PARTIAL when unreadable', async () => {
    app.sharing = true
    app.stuck = true
    expect((await tool('comms.meeting.stop_share').run({ provider: 'zoom' }, live('a'))).error?.code).toBe('E_TIMEOUT')
    app.unreadable = true
    expect((await tool('comms.meeting.stop_share').run({ provider: 'zoom' }, live('b'))).error?.code).toBe('E_PARTIAL')
  })

  it('requires an app for a window share and previews on dry run', async () => {
    expect(() => tool('comms.meeting.share').run({ provider: 'zoom', target: 'window' }, live())).toThrow()
    const out = await tool('comms.meeting.share').run(win(), dry)
    expect(out).toMatchObject({ ok: true, dry_run: true })
    expect(lock.acquired).toBe(0)
  })
})
