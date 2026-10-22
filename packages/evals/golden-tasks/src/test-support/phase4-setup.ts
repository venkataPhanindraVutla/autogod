/**
 * Phase-4 Linux run: what the container stands in for (T-406). Node built-ins only.
 *
 * The run drives the real daemon, launcher, tool servers and the Linux helper. Three things are
 * stood in, and the gate report names each:
 *  - desktop pieces the container lacks (NetworkManager, logind, a battery, a window manager) are
 *    helper fixtures (`OMNIS_<GROUP>_FIXTURE`), the same switch the helper's own tests use;
 *  - external CLIs that need a network, a daemon or a cloud account (docker, aws, npm, apt-get, an
 *    editor) are small scripts on PATH that log their argv and print a plausible reply;
 *  - input files (an image, a clip, a git remote) are built on the spot.
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { connect, createServer, type AddressInfo } from 'node:net'
import path from 'node:path'
import { deflateSync } from 'node:zlib'

export interface SetupContext {
  /** The task's own folder; `{{work}}`. */
  work: string
  /** Folder of stand-in CLIs that sits first on the tools' PATH; `{{bin}}`. */
  bin: string
  /** Variables the plan may use; a setup adds to it. */
  vars: Record<string, string>
  /** Runs after the task, pass or fail (servers, sockets). */
  cleanup: Array<() => void | Promise<void>>
}

export type Setup = (ctx: SetupContext) => void | Promise<void>

export function write(file: string, content: string | Buffer): void {
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, content)
}

// ---------------------------------------------------------------------------- input files

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

/** A real RGB PNG with a gradient, so crop, rotate and grayscale have something to change. */
export function pngBytes(width: number, height: number): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const rows: Buffer[] = []
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3)
    for (let x = 0; x < width; x += 1) {
      row[1 + x * 3] = (x * 255) / Math.max(1, width - 1)
      row[2 + x * 3] = (y * 255) / Math.max(1, height - 1)
      row[3 + x * 3] = 128
    }
    rows.push(row)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** A one-page PDF with one line of text. It has no xref table; poppler rebuilds it, which is enough to read the text back. */
export function pdfWithText(text: string): Buffer {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
  const stream = `BT /F1 12 Tf 72 700 Td (${escaped}) Tj ET`
  return Buffer.from(
    [
      '%PDF-1.4',
      '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
      '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
      '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
      `4 0 obj<</Length ${stream.length}>>stream`,
      stream,
      'endstream endobj',
      '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
      'trailer<</Root 1 0 R/Size 6>>',
      '%%EOF',
      '',
    ].join('\n'),
  )
}

/** Runs a program with argv only; setup is test code, not a tool call. */
export function run(program: string, args: string[], cwd?: string): string {
  return execFileSync(program, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
}

export function gitRepo(dir: string, files: Record<string, string>): void {
  mkdirSync(dir, { recursive: true })
  run('git', ['init', '-q', '-b', 'main'], dir)
  run('git', ['config', 'user.email', 'omnis@example.test'], dir)
  run('git', ['config', 'user.name', 'Omnis Test'], dir)
  for (const [name, content] of Object.entries(files)) write(path.join(dir, name), content)
  run('git', ['add', '-A'], dir)
  run('git', ['commit', '-q', '-m', 'Initial'], dir)
}

// ---------------------------------------------------------------------------- stand-in CLIs

/**
 * A POSIX shell script that logs its argv to `<bin>/<name>.log` and prints `reply`. Shell, not node: the docker and
 * cloud tools run their CLI under `env -i` with a fixed PATH, where `env node` would not resolve.
 */
function fakeCli(bin: string, name: string, reply: string): void {
  const file = path.join(bin, name)
  write(file, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${path.join(bin, `${name}.log`)}'\nprintf '%s' '${reply.replaceAll("'", "'\\''")}'\n`)
  chmodSync(file, 0o755)
}

/** A stand-in for `ast-grep run --pattern X --lang L --json=stream .`: every whole-word X in the files of the folder, with byte offsets. */
function astGrepStandIn(bin: string): void {
  const file = path.join(bin, 'ast-grep')
  write(
    file,
    `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const argv = process.argv.slice(2)
const pattern = argv[argv.indexOf('--pattern') + 1]
const root = process.cwd()
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name)
  if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.') ? [] : walk(full)
  return /\\.(ts|js|tsx|jsx)$/.test(entry.name) ? [full] : []
})
for (const full of walk(root)) {
  const text = fs.readFileSync(full, 'utf8')
  for (const match of text.matchAll(new RegExp('\\\\b' + pattern + '\\\\b', 'g'))) {
    const start = Buffer.byteLength(text.slice(0, match.index))
    process.stdout.write(JSON.stringify({ text: pattern, file: path.relative(root, full), kind: 'identifier', range: { byteOffset: { start, end: start + Buffer.byteLength(pattern) } } }) + '\\n')
  }
}
`,
  )
  chmodSync(file, 0o755)
}

export function installStandInClis(bin: string): void {
  mkdirSync(bin, { recursive: true })
  fakeCli(bin, 'npm', 'added 1 package\n')
  fakeCli(bin, 'code', '')
  astGrepStandIn(bin)
  // apt-get runs as the user and pkexec only passes through, so no password prompt or root is needed.
  const pkexec = path.join(bin, 'pkexec')
  write(pkexec, `#!/bin/sh\nexec "$@"\n`)
  chmodSync(pkexec, 0o755)
  fakeCli(bin, 'apt-get', 'Setting up jq\n')
}

// ---------------------------------------------------------------------------- helper fixtures

/** The Swift-shaped fixtures the Linux and Windows helpers serve through `OMNIS_<GROUP>_FIXTURE`. */
export function helperFixtures(dir: string): Record<string, string> {
  const files: Record<string, unknown> = {
    OMNIS_AUDIO_FIXTURE: {
      volume: 40,
      muted: false,
      input_gain: 55,
      inputs: [{ id: 'mic-builtin', name: 'Microphone' }],
      outputs: [
        { id: 'spk-builtin', name: 'Speakers' },
        { id: 'hp-office', name: 'Office Headphones' },
      ],
      input_id: 'mic-builtin',
      output_id: 'spk-builtin',
      apps: [{ id: '7', name: 'Player', pid: 4242, volume: 90, muted: false }],
    },
    OMNIS_DISPLAY_FIXTURE: {
      brightness: { builtin: 80, external: null },
      night_shift: { enabled: false, kelvin: 4500, schedule: 'off', schedule_start: null, schedule_end: null },
      modes: {
        builtin: null,
        external: {
          width: 2560,
          height: 1440,
          refresh_hz: 60,
          rotation: 0,
          arrangement: 'extend',
          available: [
            { width: 2560, height: 1440, refresh_hz: 60, rotation: 0 },
            { width: 1920, height: 1080, refresh_hz: 60, rotation: 0 },
          ],
        },
      },
    },
    OMNIS_POWER_FIXTURE: {
      profile: 'balanced',
      privileged: false,
      percent: 72,
      source: 'battery',
      charging: false,
      minutes_remaining: 140,
      health: 'normal',
      cycles: 210,
      consumers: [{ name: 'Browser', watts: 4 }],
      cpu_percent: 22,
      per_core: [10, 30, 20],
      used_bytes: 8000,
      cached_bytes: 1000,
      free_bytes: 4000,
      read_bytes_per_sec: 100,
      write_bytes_per_sec: 50,
      gpu_percent: null,
      anomalies: [{ name: 'Indexer', cpu_percent: 90, memory_bytes: 10 }],
    },
    OMNIS_CONNECTIVITY_FIXTURE: {
      wifi: {
        power: 'on',
        ssid: 'Home',
        ip: null,
        gateway: null,
        subnet: null,
        networks: [
          { ssid: 'Home', security: 'wpa2', rssi: -40 },
          { ssid: 'Office', security: 'open', rssi: -55 },
        ],
      },
      bluetooth: { power: 'on', devices: [] },
      input: { scroll: 'natural', pointer_acceleration: 1, tracking_speed: 1, double_click_threshold_ms: 500, backlight_supported: false },
      volumes: [
        { label: 'External', mounted: true, blockers: [] },
        { label: 'Busy Disk', mounted: true, blockers: [{ pid: 412, name: 'Preview' }] },
      ],
    },
    OMNIS_APPS_FIXTURE: {
      accessibility: 'granted',
      apps: [
        { name: 'Notes', bundle_id: 'org.example.Notes', installed: true, running: false, pid: null },
        { name: 'Editor', bundle_id: 'org.example.Editor', installed: true, running: true, pid: 321 },
      ],
      windows: [{ id: '321:1', app: 'Editor', frame: { x: 0, y: 25, width: 800, height: 600 }, minimized: false, fullscreen: false, maximized: false }],
      focused_id: '321:1',
    },
    OMNIS_UTILITIES_FIXTURE: {
      pasteboard: { types: ['text/plain'], text: 'hello', source: 'org.example.editor' },
      focus: { installed: true, enabled: false, readable: true },
    },
  }
  mkdirSync(dir, { recursive: true })
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(files)) {
    const file = path.join(dir, `${name.toLowerCase()}.json`)
    writeFileSync(file, JSON.stringify(value))
    out[name] = file
  }
  return out
}

// ---------------------------------------------------------------------------- per-task setups

/** A free loopback port: bind to 0, read it, release it. */
export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

async function listening(port: number): Promise<void> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(port, '127.0.0.1')
      socket.once('connect', () => {
        socket.destroy()
        resolve(true)
      })
      socket.once('error', () => resolve(false))
    })
    if (open) return
    if (Date.now() > deadline) throw new Error('the stand-in server did not start')
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

const pngAt =
  (name: string, width = 200, height = 150): Setup =>
  ({ work }) =>
    write(path.join(work, name), pngBytes(width, height))

function conflictedRepo(dir: string): void {
  gitRepo(dir, { 'a.txt': 'base\n', 'check.js': 'process.exit(0)\n' })
  run('git', ['checkout', '-q', '-b', 'other'], dir)
  write(path.join(dir, 'a.txt'), 'theirs\n')
  run('git', ['commit', '-q', '-am', 'Theirs'], dir)
  run('git', ['checkout', '-q', 'main'], dir)
  write(path.join(dir, 'a.txt'), 'ours\n')
  run('git', ['commit', '-q', '-am', 'Ours'], dir)
  try {
    run('git', ['merge', 'other'], dir)
  } catch {
    // The conflict is the point.
  }
}

/** Setups by golden task id. A task without an entry needs only the empty folders every task gets. */
export const SETUPS: Record<string, Setup> = {
  'uc-fil-001': ({ work }) => write(path.join(work, 'Documents', 'report.pdf'), '%PDF-1.4 report'),
  'uc-fil-003': ({ work }) => {
    write(path.join(work, 'shots', 'a.png'), 'a')
    write(path.join(work, 'shots', 'b.png'), 'b')
  },
  'uc-fil-004': ({ work }) => {
    write(path.join(work, 'notes.txt'), 'notes')
    chmodSync(path.join(work, 'notes.txt'), 0o600)
  },
  'uc-fil-005': ({ work }) => {
    write(path.join(work, 'shots', 'a.txt'), 'a')
    write(path.join(work, 'shots', 'b.txt'), 'b')
  },
  'uc-fil-006': ({ work }) => write(path.join(work, 'notes.md'), '# Notes\n\nhello world\n'),
  'uc-fil-007': pngAt('cover.png'),
  'uc-fil-008': ({ work }) =>
    void run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=1:size=64x64:rate=5', '-pix_fmt', 'yuv420p', path.join(work, 'clip.mov')]),
  'uc-fil-009': ({ work }) => {
    write(path.join(work, 'big', 'blob.bin'), Buffer.alloc(200_000, 1))
    write(path.join(work, 'small', 'note.txt'), 'x')
  },
  'uc-fil-010': ({ work }) => write(path.join(work, 'cache', 'old.tmp'), 'stale'),
  'uc-fil-011': ({ work }) => {
    write(path.join(work, 'one', 'a.txt'), 'same bytes\n'.repeat(500))
    write(path.join(work, 'two', 'b.txt'), 'same bytes\n'.repeat(500))
  },
  'uc-dev-001': ({ work }) => write(path.join(work, 'repo', 'package.json'), '{"name":"repo","version":"1.0.0"}\n'),
  'uc-dev-002': ({ work }) => write(path.join(work, 'repo', 'src.ts'), 'export const OldName = 1\nexport const other = OldName + 1\n'),
  'uc-dev-003': ({ work }) => write(path.join(work, 'repo', 'src.ts'), 'export function loadConfig() { return 1 }\nexport const x = loadConfig()\n'),
  'uc-dev-005': ({ work }) => write(path.join(work, '.bashrc'), '# profile\n'),
  'uc-dev-007': ({ work }) => write(path.join(work, 'repo', 'package.json'), '{"name":"repo","version":"1.0.0","dependencies":{}}\n'),
  'uc-dev-009': ({ work, vars }) => {
    gitRepo(path.join(work, 'seed'), { 'README.md': '# Example\n' })
    run('git', ['clone', '-q', '--bare', path.join(work, 'seed'), path.join(work, 'remote.git')])
    vars.remote = `file://${path.join(work, 'remote.git')}`
  },
  'uc-dev-010': ({ work }) => {
    gitRepo(path.join(work, 'repo'), { 'README.md': '# Example\n' })
    write(path.join(work, 'repo', 'fixture.txt'), 'fixture\n')
    run('git', ['add', 'fixture.txt'], path.join(work, 'repo'))
  },
  'uc-dev-011': ({ work }) => {
    const repo = path.join(work, 'repo')
    gitRepo(repo, { 'README.md': '# Example\n' })
    run('git', ['init', '-q', '--bare', path.join(work, 'remote.git')])
    run('git', ['remote', 'add', 'origin', path.join(work, 'remote.git')], repo)
  },
  'uc-dev-012': ({ work }) => conflictedRepo(path.join(work, 'repo')),
  'uc-dev-013': ({ work }) => write(path.join(work, 'repo', 'test_ok.py'), 'def test_ok():\n    assert 1 + 1 == 2\n'),
  'uc-dev-014': async ({ work, vars, cleanup }) => {
    const port = await freePort()
    // A separate process: the kill must hit the listener, never the test runner.
    const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(${port}, '127.0.0.1')`], { cwd: work, stdio: 'ignore' })
    cleanup.push(() => {
      child.kill('SIGKILL')
    })
    await listening(port)
    vars.port = String(port)
    vars.pid = String(child.pid)
  },
  'uc-dev-015': async ({ vars, cleanup }) => {
    const server = createHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    vars.port = String((server.address() as AddressInfo).port)
  },
  'uc-dev-016': ({ work }) => write(path.join(work, 'repo', 'Dockerfile'), 'FROM scratch\n'),
  'uc-dev-017': ({ work }) =>
    write(path.join(work, 'repo', 'docker-compose.yml'), 'services:\n  db:\n    image: postgres:16\n  redis:\n    image: redis:7\n'),
  'uc-dev-018': ({ work }) => void mkdirSync(path.join(work, 'aws'), { recursive: true }),
  'uc-med-003': pngAt('photo.png'),
  'uc-med-004': pngAt('photo.png'),
  'uc-med-005': pngAt('portrait.png'),
}
