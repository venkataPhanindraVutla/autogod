import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * Runs `/usr/bin/swiftc`. SDKROOT from the environment wins; otherwise the newest
 * /Library/Developer/CommandLineTools/SDKs/MacOSX<N>.sdk whose probe compile succeeds is used
 * (some SDK versions cannot build the helper) and the choice is cached. An x64 Node on Apple
 * silicon starts swiftc under Rosetta, where its arm64-only driver cannot load, so it is run
 * through `arch -arm64` there.
 */
let swiftcSetup: { env: NodeJS.ProcessEnv; prefix: string[] } | undefined
// Async on purpose: a synchronous compile blocks the worker's event loop, and a compile that
// outlasts vitest's 60 s worker RPC timeout shows up as "Timeout calling onTaskUpdate".
const execFileAsync = promisify(execFile)
async function swiftcRun(prefix: string[], env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<void> {
  await execFileAsync(prefix[0] ?? '/usr/bin/swiftc', [...prefix.slice(1), ...args], { cwd, env })
}
export async function swiftc(args: string[], cwd?: string): Promise<void> {
  if (!swiftcSetup) {
    let prefix = ['/usr/bin/swiftc']
    if (process.arch === 'x64') {
      try {
        execFileSync('/usr/bin/arch', ['-arm64', '/usr/bin/true'], { stdio: 'pipe' })
        prefix = ['/usr/bin/arch', '-arm64', '/usr/bin/swiftc']
      } catch {
        // an Intel Mac: run swiftc directly
      }
    }
    let env: NodeJS.ProcessEnv = { ...process.env }
    if (!process.env.SDKROOT) {
      const sdks = '/Library/Developer/CommandLineTools/SDKs'
      const version = (name: string): number[] => name.replace(/^MacOSX|\.sdk$/g, '').split('.').map(Number)
      const candidates = (existsSync(sdks) ? readdirSync(sdks) : [])
        .filter((name) => /^MacOSX\d+(?:\.\d+)*\.sdk$/.test(name))
        .sort((a, b) => {
          const [x, y] = [version(a), version(b)]
          for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
          return 0
        })
      const probeDir = mkdtempSync(path.join(tmpdir(), 'omnis-sdk-probe-'))
      try {
        const source = path.join(probeDir, 'probe.swift')
        writeFileSync(source, 'import Darwin\n@main struct Probe { static func main() { _ = getpid() } }\n')
        for (const name of candidates) {
          const trial = { ...process.env, SDKROOT: path.join(sdks, name) }
          try {
            await swiftcRun(prefix, trial, ['-parse-as-library', '-o', path.join(probeDir, 'probe'), source])
            env = trial
            break
          } catch {
            // try the next SDK
          }
        }
      } finally {
        rmSync(probeDir, { recursive: true, force: true })
      }
    }
    swiftcSetup = { env, prefix }
  }
  await swiftcRun(swiftcSetup.prefix, swiftcSetup.env, args, cwd)
}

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

beforeAll(async () => {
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
