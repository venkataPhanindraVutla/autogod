import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { CapabilitySchema } from '../../../../../capability-spec/src/index.ts'
import type { HelperToolResult } from '../bridge.js'
import {
  CLIPBOARD_HISTORY_LIMIT,
  configureUtilities,
  readUtilityLogs,
  resetUtilities,
  utilCalendar,
  utilClipboard,
  utilNotify,
  utilTimer,
  utilityCapabilities,
  type UtilityBridge,
} from './utilities.js'

/**
 * Live EventKit, pasteboard, Notification Center, and Shortcuts are not called.
 * Manual check, after the integrator adds the Swift dispatch cases: run the
 * helper against a disposable calendar and confirm the default pasteboard
 * and Focus state are unchanged.
 */

const dirs: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t130-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  resetUtilities()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function ctx(overrides: { dryRun?: boolean; idempotencyKey?: string } = {}) {
  return {
    dryRun: overrides.dryRun ?? false,
    idempotencyKey: overrides.idempotencyKey,
    signal: undefined,
  }
}

function helperResult(partial: Partial<HelperToolResult> & Pick<HelperToolResult, 'ok'>): HelperToolResult {
  if (!partial.ok) {
    return {
      ok: false,
      dry_run: partial.dry_run ?? false,
      before: partial.before ?? null,
      after: null,
      undo_handle: null,
      undo_unavailable_reason: 'the request was rejected before it ran',
      error: partial.error,
    }
  }
  return {
    ok: true,
    dry_run: partial.dry_run ?? false,
    before: partial.before ?? null,
    after: partial.after ?? null,
    undo_handle: null,
    undo_unavailable_reason: 'helper undo is owned by the tool journal',
  }
}

function denied(explanation: string): HelperToolResult {
  return helperResult({
    ok: false,
    error: { code: 'E_DENIED', explanation },
  })
}

function unsupported(explanation: string): HelperToolResult {
  return helperResult({
    ok: false,
    error: { code: 'E_UNSUPPORTED', explanation },
  })
}

describe('T-130 utilities', () => {
  it('declares tier, rungs, dry_run, idempotency, and escalation for each capability', () => {
    expect(utilityCapabilities.map((item) => item.id)).toEqual([
      'util.calendar.run',
      'util.timer.run',
      'util.clipboard.run',
      'util.notify.send',
    ])
    for (const meta of utilityCapabilities) {
      const parsed = CapabilitySchema.parse({
        ...meta,
        rungs: [...meta.rungs],
        tier_escalation: [...meta.tier_escalation],
      })
      expect(parsed.dry_run).toBe(true)
      expect(parsed.tier).toBe(1)
      expect(parsed.rungs).toEqual(['T0'])
      expect(parsed.idempotency_key?.length).toBeGreaterThan(0)
      for (const rule of parsed.tier_escalation) expect(rule.raise_to).toBeGreaterThan(parsed.tier)
    }
    expect(utilityCapabilities[0]?.tier_escalation).toEqual([{ trigger: 'external_recipient', raise_to: 2 }])
  })

  it('Timers survive a daemon restart', async () => {
    const dir = tempDir()
    const now = new Date('2026-06-15T00:00:00.000Z')
    configureUtilities({ now: () => now })
    const created = await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 60, label: 'tea' },
      ctx({ idempotencyKey: 'timer-1' }),
    )
    expect(created.ok).toBe(true)
    const file = readFileSync(path.join(dir, 'omnis-utilities.json'), 'utf8')
    expect(file).toContain('tea')
    resetUtilities()
    const listed = await utilTimer.run({ action: 'list', state_dir: dir }, ctx())
    expect(listed.ok).toBe(true)
    expect(listed.after).toEqual({
      timers: [
        {
          id: (created.after as { id: string }).id,
          label: 'tea',
          due_at: '2026-06-15T00:01:00.000Z',
          repeat: 'none',
          kind: 'countdown',
          fired: false,
        },
      ],
    })
  })

  it('clipboard skips concealed and password-manager entries', async () => {
    const dir = tempDir()
    const seen: string[] = []
    const queue = [
      { concealed: 'true', types: 'public.utf8-plain-text', source_bundle_id: 'com.apple.TextEdit', text: 'concealed-secret-value' },
      {
        concealed: 'false',
        types: 'org.nspasteboard.ConcealedType,public.utf8-plain-text',
        source_bundle_id: 'com.apple.TextEdit',
        text: 'type-secret-value',
      },
      {
        concealed: 'false',
        types: 'public.utf8-plain-text',
        source_bundle_id: 'com.1password.1password',
        text: 'manager-secret-value',
      },
    ]
    const bridge: UtilityBridge = {
      async call(request) {
        seen.push(request.method)
        const next = queue.shift()
        return helperResult({ ok: true, after: next ?? { concealed: 'true', text: '' } })
      },
    }
    configureUtilities({ bridge })
    await utilClipboard.run({ action: 'set_history', state_dir: dir, enabled: true }, ctx({ idempotencyKey: 'hist-on' }))
    const concealed = await utilClipboard.run({ action: 'read', state_dir: dir }, ctx({ idempotencyKey: 'read-1' }))
    const typed = await utilClipboard.run({ action: 'read', state_dir: dir }, ctx({ idempotencyKey: 'read-2' }))
    const manager = await utilClipboard.run({ action: 'read', state_dir: dir }, ctx({ idempotencyKey: 'read-3' }))
    expect(concealed.after).toEqual({ skipped: 'concealed' })
    expect(typed.after).toEqual({ skipped: 'concealed' })
    expect(manager.after).toEqual({ skipped: 'password_manager' })
    const history = await utilClipboard.run({ action: 'list_history', state_dir: dir }, ctx())
    expect(history.after).toEqual({ enabled: true, entries: [] })
    const stored = readFileSync(path.join(dir, 'omnis-utilities.json'), 'utf8')
    const packed = JSON.stringify({ concealed, typed, manager, history, logs: readUtilityLogs() })
    for (const secret of ['concealed-secret-value', 'type-secret-value', 'manager-secret-value']) {
      expect(packed).not.toContain(secret)
      expect(stored).not.toContain(secret)
    }
    expect(seen).toEqual(['utilities.clipboard.read', 'utilities.clipboard.read', 'utilities.clipboard.read'])
  })

  it('history is off by default', async () => {
    const dir = tempDir()
    let text = ''
    const bridge: UtilityBridge = {
      async call(request) {
        if (request.method === 'utilities.clipboard.read') {
          return helperResult({
            ok: true,
            after: { concealed: 'false', types: 'public.utf8-plain-text', source_bundle_id: 'com.apple.TextEdit', text, byte_length: String(text.length) },
          })
        }
        if (request.method === 'utilities.clipboard.write' && !request.dry_run) {
          text = request.params?.text ?? ''
          return helperResult({ ok: true, after: { byte_length: String(Buffer.byteLength(text)) } })
        }
        return unsupported('the helper does not implement that method')
      },
    }
    configureUtilities({ bridge })
    const written = await utilClipboard.run(
      { action: 'write', state_dir: dir, text: 'alpha-snippet' },
      ctx({ idempotencyKey: 'write-1' }),
    )
    expect(written.ok).toBe(true)
    expect(JSON.stringify(written)).not.toContain('alpha-snippet')
    const read = await utilClipboard.run({ action: 'read', state_dir: dir }, ctx())
    expect(read.after).toMatchObject({ kind: 'text', text: 'alpha-snippet' })
    const history = await utilClipboard.run({ action: 'list_history', state_dir: dir }, ctx())
    expect(history.after).toEqual({ enabled: false, entries: [] })
    expect(readFileSync(path.join(dir, 'omnis-utilities.json'), 'utf8')).not.toContain('alpha-snippet')
    expect(readUtilityLogs().join('\n')).not.toContain('alpha-snippet')
  })

  it('opt-in history records plain text and drops the oldest past the retention limit', async () => {
    const dir = tempDir()
    let text = ''
    configureUtilities({
      bridge: {
        async call(request) {
          if (request.method === 'utilities.clipboard.read') {
            return helperResult({
              ok: true,
              after: { concealed: 'false', types: 'public.utf8-plain-text', source_bundle_id: 'com.apple.Notes', text },
            })
          }
          if (request.method === 'utilities.clipboard.write' && !request.dry_run) {
            text = request.params?.text ?? ''
            return helperResult({ ok: true, after: { byte_length: '1' } })
          }
          return unsupported('the helper does not implement that method')
        },
      },
    })
    await utilClipboard.run({ action: 'set_history', state_dir: dir, enabled: true }, ctx({ idempotencyKey: 'on' }))
    for (let index = 0; index < CLIPBOARD_HISTORY_LIMIT + 1; index += 1) {
      const result = await utilClipboard.run(
        { action: 'write', state_dir: dir, text: `snippet-${index}` },
        ctx({ idempotencyKey: `w-${index}` }),
      )
      expect(result.ok).toBe(true)
    }
    const history = await utilClipboard.run({ action: 'list_history', state_dir: dir }, ctx())
    const entries = (history.after as { entries: Array<{ text: string }> }).entries
    expect(entries).toHaveLength(CLIPBOARD_HISTORY_LIMIT)
    expect(entries[0]?.text).toBe('snippet-1')
    expect(entries.at(-1)?.text).toBe(`snippet-${CLIPBOARD_HISTORY_LIMIT}`)
    const repeated = await utilClipboard.run(
      { action: 'write', state_dir: dir, text: `snippet-${CLIPBOARD_HISTORY_LIMIT}` },
      ctx({ idempotencyKey: `w-${CLIPBOARD_HISTORY_LIMIT}` }),
    )
    expect(repeated.ok).toBe(true)
    const again = await utilClipboard.run({ action: 'list_history', state_dir: dir }, ctx())
    expect((again.after as { entries: unknown[] }).entries).toHaveLength(CLIPBOARD_HISTORY_LIMIT)
  })

  it('util.calendar.run returns E_DENIED when calendar access is denied', async () => {
    configureUtilities({
      bridge: {
        async call() {
          return denied('Calendar access is denied')
        },
      },
    })
    const result = await utilCalendar.run(
      { action: 'query', store: 'event', start: '2026-06-15T00:00:00.000Z', end: '2026-06-16T00:00:00.000Z' },
      ctx(),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'Calendar access is denied' })
  })

  it('util.timer.run returns E_UNSUPPORTED for an unknown timezone', async () => {
    const result = await utilTimer.run({ action: 'clock', timezone: 'Not/AZone' }, ctx())
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'timezone is not an IANA name' })
  })

  it('util.clipboard.run returns E_DENIED when clipboard access is denied', async () => {
    const dir = tempDir()
    configureUtilities({
      bridge: {
        async call() {
          return denied('Clipboard access is denied')
        },
      },
    })
    const result = await utilClipboard.run({ action: 'read', state_dir: dir }, ctx())
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'Clipboard access is denied' })
  })

  it('util.notify.send returns E_UNSUPPORTED when the Focus shortcut is missing', async () => {
    const dir = tempDir()
    const calls: string[] = []
    configureUtilities({
      bridge: {
        async call(request) {
          calls.push(`${request.method}:${request.params?.shortcut ?? ''}`)
          return unsupported('Focus has no public toggle API; the Omnis Focus shortcut is not installed')
        },
      },
    })
    const preview = await utilNotify.run({ action: 'focus', state_dir: dir, enabled: true, minutes: 60 }, ctx({ dryRun: true }))
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(calls).toEqual([])
    const result = await utilNotify.run(
      { action: 'focus', state_dir: dir, enabled: true, minutes: 60 },
      ctx({ idempotencyKey: 'focus-1' }),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'Focus has no public toggle API; the Omnis Focus shortcut is not installed',
    })
    expect(calls).toEqual(['utilities.notify.focus:Omnis Focus'])
  })

  it('calendar create dry_run does not call the helper and does not echo recipients', async () => {
    const dir = tempDir()
    const calls: string[] = []
    configureUtilities({
      bridge: {
        async call(request) {
          calls.push(request.method)
          return helperResult({ ok: true, after: { id: 'evt-1' } })
        },
      },
    })
    const preview = await utilCalendar.run(
      {
        action: 'create',
        state_dir: dir,
        store: 'reminder',
        title: 'Pay rent',
        start: '2026-06-16T15:00:00.000Z',
        recipients: ['dave@example.com'],
      },
      ctx({ dryRun: true }),
    )
    expect(preview.dry_run).toBe(true)
    expect(preview.ok).toBe(true)
    expect(calls).toEqual([])
    expect(JSON.stringify(preview)).not.toContain('dave@example.com')
    const live = await utilCalendar.run(
      {
        action: 'create',
        state_dir: dir,
        store: 'event',
        title: 'Standup',
        start: '2026-06-16T15:00:00.000Z',
        end: '2026-06-16T15:30:00.000Z',
        recipients: ['dave@example.com'],
      },
      ctx({ idempotencyKey: 'cal-1' }),
    )
    expect(live.ok).toBe(true)
    expect(calls).toEqual(['utilities.calendar.create'])
    expect(JSON.stringify(live)).not.toContain('dave@example.com')
    expect((live.after as { recipient_count: number }).recipient_count).toBe(1)
    const stored = readFileSync(path.join(dir, 'omnis-utilities.json'), 'utf8')
    expect(stored).not.toContain('dave@example.com')
    const again = await utilCalendar.run(
      {
        action: 'create',
        state_dir: dir,
        store: 'event',
        title: 'Standup',
        start: '2026-06-16T15:00:00.000Z',
        end: '2026-06-16T15:30:00.000Z',
        recipients: ['dave@example.com'],
      },
      ctx({ idempotencyKey: 'cal-1' }),
    )
    expect(again).toEqual(live)
    expect(calls).toEqual(['utilities.calendar.create'])
  })

  it('a repeated timer idempotency key does not create a second timer', async () => {
    const dir = tempDir()
    configureUtilities({ now: () => new Date('2026-06-15T00:00:00.000Z') })
    const first = await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 60, label: 'tea' },
      ctx({ idempotencyKey: 'same' }),
    )
    const second = await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 60, label: 'tea' },
      ctx({ idempotencyKey: 'same' }),
    )
    expect(second).toEqual(first)
    const clash = await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 120, label: 'tea' },
      ctx({ idempotencyKey: 'same' }),
    )
    expect(clash.error?.code).toBe('E_DENIED')
    const listed = await utilTimer.run({ action: 'list', state_dir: dir }, ctx())
    expect((listed.after as { timers: unknown[] }).timers).toHaveLength(1)
  })

  it('undo removes a timer created by set_timer', async () => {
    const dir = tempDir()
    configureUtilities({ now: () => new Date('2026-06-15T00:00:00.000Z') })
    const created = await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 30, label: 'tea' },
      ctx({ idempotencyKey: 'make' }),
    )
    const handle = created.undo_handle
    expect(typeof handle).toBe('string')
    const undone = await utilTimer.run({ action: 'undo', state_dir: dir, undo_handle: handle }, ctx({ idempotencyKey: 'undo-1' }))
    expect(undone.ok).toBe(true)
    const listed = await utilTimer.run({ action: 'list', state_dir: dir }, ctx())
    expect(listed.after).toEqual({ timers: [] })
  })

  it('world clock uses IANA zones across daylight saving', async () => {
    const cases = [
      { now: '2026-01-15T17:00:00.000Z', zone: 'America/New_York', hour: 12 },
      { now: '2026-07-15T16:00:00.000Z', zone: 'America/New_York', hour: 12 },
      { now: '2026-06-15T00:00:00.000Z', zone: 'Asia/Tokyo', hour: 9 },
    ]
    for (const item of cases) {
      configureUtilities({ now: () => new Date(item.now) })
      const result = await utilTimer.run({ action: 'clock', timezone: item.zone }, ctx())
      expect(result.ok).toBe(true)
      expect(result.after).toMatchObject({ timezone: item.zone, hour: item.hour })
    }
    configureUtilities({ now: () => new Date('2026-06-14T23:00:00.000Z') })
    const dir = tempDir()
    const alarm = await utilTimer.run(
      { action: 'set_alarm', state_dir: dir, hour: 9, minute: 0, timezone: 'Asia/Tokyo', label: 'standup', repeat: 'daily' },
      ctx({ idempotencyKey: 'alarm-1' }),
    )
    expect(alarm.ok).toBe(true)
    expect(alarm.after).toMatchObject({ due_at: '2026-06-15T00:00:00.000Z', kind: 'alarm' })
  })

  it('a due timer notifies through the bridge', async () => {
    const dir = tempDir()
    let now = new Date('2026-06-15T00:00:00.000Z')
    const posts: Array<Record<string, string> | undefined> = []
    configureUtilities({
      now: () => now,
      bridge: {
        async call(request) {
          if (request.method === 'utilities.notify.post') {
            posts.push(request.params)
            return helperResult({ ok: true, after: { delivered: 'true' } })
          }
          return unsupported('the helper does not implement that method')
        },
      },
    })
    await utilTimer.run(
      { action: 'set_timer', state_dir: dir, duration_seconds: 60, label: 'tea' },
      ctx({ idempotencyKey: 'due-1' }),
    )
    now = new Date('2026-06-15T00:02:00.000Z')
    const preview = await utilTimer.run({ action: 'sweep', state_dir: dir }, ctx({ dryRun: true }))
    expect(preview.dry_run).toBe(true)
    expect(posts).toHaveLength(0)
    const swept = await utilTimer.run({ action: 'sweep', state_dir: dir }, ctx({ idempotencyKey: 'sweep-1' }))
    expect(swept.ok).toBe(true)
    expect(posts).toHaveLength(1)
    expect(posts[0]?.title).toBe('Timer')
    expect(posts[0]?.sound).toBe('default')
    expect(JSON.stringify(swept)).not.toContain('tea')
    const listed = await utilTimer.run({ action: 'list', state_dir: dir }, ctx())
    expect((listed.after as { timers: Array<{ fired: boolean }> }).timers[0]?.fired).toBe(true)
  })

  it('a posted notification result does not contain the body', async () => {
    const dir = tempDir()
    configureUtilities({
      bridge: {
        async call(request) {
          if (request.dry_run) return helperResult({ ok: true, dry_run: true, after: { delivered: 'true' } })
          if (request.method === 'utilities.notify.post') return helperResult({ ok: true, after: { delivered: 'true' } })
          return unsupported('the helper does not implement that method')
        },
      },
    })
    const result = await utilNotify.run(
      { action: 'post', state_dir: dir, title: 'Download', body: 'sk-shouldnotappear' },
      ctx({ idempotencyKey: 'post-1' }),
    )
    expect(result.ok).toBe(true)
    expect(result.undo_handle).toBeNull()
    expect(result.undo_unavailable_reason).toBe('a posted notification cannot be recalled')
    expect(JSON.stringify(result)).not.toContain('sk-shouldnotappear')
    expect(readUtilityLogs().join('\n')).not.toContain('sk-shouldnotappear')
    expect(readFileSync(path.join(dir, 'omnis-utilities.json'), 'utf8')).not.toContain('sk-shouldnotappear')
  })

  it('an argument cannot lower the tier', async () => {
    const result = await utilTimer.run({ action: 'clock', timezone: 'UTC', tier: 0 }, ctx())
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(utilTimer.tier).toBe(1)
    expect(utilCalendar.tier).toBe(1)
    expect(utilClipboard.tier).toBe(1)
    expect(utilNotify.tier).toBe(1)
  })

  it('the default bridge does not call the operating system', async () => {
    // No helper configured, whatever the ambient env says (the Linux container exports one).
    vi.stubEnv('OMNIS_NATIVE_HELPER', undefined)
    vi.stubEnv('OMNIS_MACOS_HELPER', undefined)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const result = await utilCalendar.run(
      { action: 'query', store: 'event', start: '2026-06-15T00:00:00.000Z', end: '2026-06-16T00:00:00.000Z' },
      ctx(),
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the helper does not implement that method' })
  })
})
