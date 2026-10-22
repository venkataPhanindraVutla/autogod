import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { swiftc } from '@omnis/shared/testing/swift'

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

// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  work = mkdtempSync(path.join(tmpdir(), 'omnis-gui-swift-'))
  writeFileSync(path.join(work, 'fixture.json'), JSON.stringify(fixture))
  binary = await buildRealHelper()
}, 240_000)

/**
 * Compiles every file in Sources/ (Bridge.swift hook included), cached per source hash in the OS
 * temp dir. Reading by path is allowed; importing another tool is not, so this mirrors the
 * native-os test helper instead of importing it. The live backend is compiled in with no flag; tests only ever run it behind a fixture.
 */
async function buildRealHelper(): Promise<string> {
  const files = readdirSync(sources).filter((n) => n.endsWith('.swift')).sort().map((n) => path.join(sources, n))
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update(readFileSync(file))
  const dir = path.join(tmpdir(), `omnis-gui-helper-${hash.digest('hex').slice(0, 16)}`)
  const out = path.join(dir, 'helper')
  const ready = path.join(dir, 'ready')
  if (existsSync(ready)) return out
  mkdirSync(dir, { recursive: true })
  const lock = path.join(dir, 'lock')
  const deadline = Date.now() + 200_000
  for (;;) {
    if (existsSync(ready)) return out
    try {
      mkdirSync(lock)
      break
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > 240_000) rmSync(lock, { recursive: true, force: true })
      } catch {
        // lock vanished; retry
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the helper build')
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
  try {
    if (!existsSync(ready)) {
      const temp = `${out}.${process.pid}`
      await swiftc(['-parse-as-library', '-o', temp, ...files], helperRoot)
      renameSync(temp, out)
      spawnSync(out, [], { input: '{"id":"w","method":"warm.noop"}\n', encoding: 'utf8', timeout: 60_000 })
      writeFileSync(ready, '')
    }
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
  return out
}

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

describe.skipIf(process.platform !== 'darwin')('T-230 GUI.swift fixture dispatch', () => {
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

  it('never drives Omnis itself: its Confirm button, or input while it is in front (review 2026-10-23)', () => {
    const omnis = {
      ...fixture,
      frontmost: 'ai.omnis.shell',
      elements: [...fixture.elements, { ref: '77:0.1', app: 'ai.omnis.shell', role: 'AXButton', title: 'Confirm', enabled: true }],
    }
    writeFileSync(path.join(work, 'omnis.json'), JSON.stringify(omnis))
    const env = { OMNIS_GUI_FIXTURE: path.join(work, 'omnis.json') }
    for (const [method, params] of [
      ['gui.ax.find', { app: 'ai.omnis.shell', role: 'AXButton' }],
      ['gui.ax.press', { ref: '77:0.1' }],
      ['gui.ax.set_value', { ref: '77:0.1', value: 'x' }],
      ['gui.vision.key', { chord: 'return' }],
      ['gui.vision.type', { text: 'yes' }],
      ['gui.vision.click', { x: '10', y: '10' }],
    ] as const) {
      for (const dryRun of [true, false]) {
        const result = ask(method, params, dryRun, env)
        expect(result.error?.code, `${method} dry=${dryRun}`).toBe('E_DENIED')
        expect(result.error?.explanation).toBe('Omnis does not drive its own window')
      }
    }
    // Another app's button is still pressable while Omnis is in front; reading is never blocked.
    expect(ask('gui.ax.press', { ref: '42:0.1' }, false, env).ok).toBe(true)
    expect(ask('gui.ax.read_value', { ref: '42:0.2' }, false, env).ok).toBe(true)
  })

  it('failure path: a denied permission is E_DENIED', () => {
    writeFileSync(path.join(work, 'denied.json'), JSON.stringify({ ...fixture, accessibility: 'denied' }))
    const result = ask('gui.ax.find', { app: 'com.example.app', role: 'AXButton' }, false, { OMNIS_GUI_FIXTURE: path.join(work, 'denied.json') })
    expect(result.error?.code).toBe('E_DENIED')
  })

  it('failure path: with no fixture and no OMNIS_GUI_LIVE every mutating method is E_UNSUPPORTED and posts nothing', () => {
    // The gate returns before any permission read or framework call, so no event can be created.
    const calls: Array<[string, Record<string, string>]> = [
      ['gui.vision.click', { x: '1', y: '1' }],
      ['gui.vision.type', { text: 'x' }],
      ['gui.vision.key', { chord: 'cmd+a' }],
      ['gui.vision.scroll', { dy: '5' }],
      ['gui.ax.press', { ref: '1:0' }],
      ['gui.ax.set_value', { ref: '1:0', value: 'v' }],
    ]
    for (const [method, params] of calls) {
      const result = ask(method, params, false, {})
      expect(result.ok, method).toBe(false)
      expect(result.error, method).toEqual({
        code: 'E_UNSUPPORTED',
        explanation: 'live GUI input is disabled (OMNIS_GUI_LIVE not set)',
      })
    }
  })

  it('this suite never enables live input', () => {
    expect(readFileSync(import.meta.filename, 'utf8').split('OMNIS_GUI_' + 'LIVE=1').length).toBe(1)
    expect(process.env.OMNIS_GUI_LIVE).toBeUndefined()
  })
})
