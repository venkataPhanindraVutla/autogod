import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

const helperRoot = path.resolve(import.meta.dirname, '../native-os/helpers/macos-swift')
const sources = path.join(helperRoot, 'Sources')
let work: string
let binary: string

const fixture = {
  accessibility: 'granted',
  screen_recording: 'granted',
  display: { width: 1440, height: 900 },
  input_count: 7,
  elements: [
    { ref: '42:0.1', app: 'com.example.app', role: 'AXButton', title: 'Save', enabled: true },
    { ref: '42:0.2', app: 'com.example.app', role: 'AXTextField', title: 'Name', value: 'abc', settable: true },
    { ref: '42:0.3', app: 'com.example.app', role: 'AXSecureTextField', title: 'Pass', value: 'hunter2' },
    { ref: '42:0.4', app: 'com.example.app', role: 'AXButton', title: 'Off', enabled: false },
  ],
}

beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-gui-swift-'))
  // The hook is applied to a temporary copy: Bridge.swift itself is integrator-owned.
  const bridge = readFileSync(path.join(sources, 'Bridge.swift'), 'utf8')
  const marker = '    default:\n      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")'
  if (!bridge.includes(marker)) throw new Error('Bridge.swift dispatch default changed; update the hook marker')
  const hooked = bridge.replace(
    marker,
    '    default:\n      if let result = guiDispatch(method: method, params: params, dryRun: dryRun) { return result }\n      return failure(dryRun: dryRun, code: "E_UNSUPPORTED", explanation: "the helper does not implement that method")',
  )
  writeFileSync(path.join(work, 'Bridge.swift'), hooked)
  writeFileSync(path.join(work, 'fixture.json'), JSON.stringify(fixture))
  binary = path.join(work, 'helper')
  // No `-D GUI_LIVE`: the framework build is a follow-up, so this compiles with Darwin only.
  execFileSync(
    '/usr/bin/swiftc',
    [
      '-parse-as-library',
      '-o',
      binary,
      path.join(sources, 'JSON.swift'),
      path.join(sources, 'Permissions.swift'),
      path.join(sources, 'Main.swift'),
      path.join(sources, 'GUI.swift'),
      path.join(work, 'Bridge.swift'),
    ],
    { cwd: helperRoot, stdio: 'pipe' },
  )
}, 180_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

function ask(method: string, params: Record<string, string>, dryRun = false, env: Record<string, string> = { OMNIS_GUI_FIXTURE: path.join(work, 'fixture.json') }) {
  const line = JSON.stringify({ id: 'r1', method, params, dry_run: dryRun })
  const run = spawnSync(binary, [], { input: `${line}\n`, env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8', timeout: 60_000 })
  return JSON.parse(run.stdout.trim()).result as {
    ok: boolean
    after: Record<string, unknown>
    error?: { code: string; explanation: string }
  }
}

describe('T-230 GUI.swift fixture dispatch', () => {
  it('finds elements by role and title from the fixture', () => {
    const result = ask('gui.ax.find', { app: 'com.example.app', role: 'AXButton', title: 'sav' })
    expect(result.ok).toBe(true)
    expect(result.after.count).toBe(1)
  })

  it('press, set_value and click honour dry_run and never need a screen', () => {
    expect(ask('gui.ax.press', { ref: '42:0.1' }, true).after.pressed).toBe(false)
    expect(ask('gui.ax.press', { ref: '42:0.1' }).after.pressed).toBe(true)
    const set = ask('gui.ax.set_value', { ref: '42:0.2', value: 'zzz' })
    expect(JSON.stringify(set)).not.toContain('zzz')
    expect(ask('gui.vision.click', { x: '10', y: '10' }).ok).toBe(true)
    expect(ask('gui.vision.key', { chord: 'cmd+shift+4' }).ok).toBe(true)
  })

  it('failure paths: secure field, disabled element, off-screen point, unknown key', () => {
    expect(ask('gui.ax.read_value', { ref: '42:0.3' }).error?.code).toBe('E_DENIED')
    expect(ask('gui.ax.press', { ref: '42:0.4' }).error?.code).toBe('E_UNSUPPORTED')
    expect(ask('gui.vision.click', { x: '5000', y: '10' }).error?.code).toBe('E_UNSUPPORTED')
    expect(ask('gui.vision.key', { chord: 'cmd+bogus' }).error?.code).toBe('E_UNSUPPORTED')
  })

  it('reads the input counter and returns a screenshot reference without bytes', () => {
    expect(ask('gui.input.count', {}).after.count).toBe(7)
    const shot = ask('gui.vision.screenshot', { path: '/tmp/omnis-fixture-shot.png' })
    expect(shot.after).toEqual({ path: '/tmp/omnis-fixture-shot.png', width: 1440, height: 900 })
  })

  it('failure path: a denied permission is E_DENIED', () => {
    writeFileSync(path.join(work, 'denied.json'), JSON.stringify({ ...fixture, accessibility: 'denied' }))
    const result = ask('gui.ax.find', { app: 'com.example.app', role: 'AXButton' }, false, { OMNIS_GUI_FIXTURE: path.join(work, 'denied.json') })
    expect(result.error?.code).toBe('E_DENIED')
  })

  it('failure path: without a fixture the non-framework build says E_UNSUPPORTED, not success', () => {
    const result = ask('gui.vision.click', { x: '1', y: '1' }, false, {})
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'requires the framework build (follow-up task)' })
  })
})
