import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { testGrant } from '@omnis/shared/testing/grant'
import type { PlatformInfo } from '@omnis/shared/platform'
import { afterEach, describe, expect, it } from 'vitest'
import { executeShell, type ShellArgs, type ShellCall } from './index.js'
import { findGitBash, gitBashCandidates, isWslLauncher, parsePtyPidLine, plainTerminalText, windowsShellArgv } from './windows.js'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t401-shell-'))
  dirs.push(dir)
  return dir
}

const win = (env: Record<string, string>): PlatformInfo => ({ os: 'win32', env, homedir: 'C:\\Users\\a', username: 'a' })

describe('Git Bash discovery', () => {
  const env = { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', PATH: 'C:\\Windows\\System32;C:\\tools', PATHEXT: '.EXE' }

  it('looks under the Git install folders first', () => {
    expect(gitBashCandidates(win(env))).toEqual([
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
      'C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
    ])
    const present = new Set(['C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe', 'C:\\tools\\bash.exe'])
    expect(findGitBash(win(env), (file) => present.has(file))).toBe('C:\\Users\\a\\AppData\\Local\\Programs\\Git\\bin\\bash.exe')
  })

  it('falls back to PATH, but never the WSL launcher', () => {
    expect(findGitBash(win(env), (file) => file === 'C:\\tools\\bash.exe')).toBe('C:\\tools\\bash.exe')
    expect(findGitBash(win(env), (file) => file === 'C:\\Windows\\System32\\bash.exe')).toBeUndefined()
    expect(isWslLauncher('C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe')).toBe(true)
    expect(isWslLauncher('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(false)
  })

  it('nothing installed is undefined', () => {
    expect(findGitBash(win(env), () => false)).toBeUndefined()
  })
})

describe('ConPTY framing', () => {
  it('reads the pid line and refuses anything else', () => {
    expect(parsePtyPidLine('{"pty_pid":4321}\r')).toBe(4321)
    expect(parsePtyPidLine('{"pty_pid":0}')).toBeNull()
    expect(parsePtyPidLine('hello')).toBeNull()
  })

  it('strips terminal control sequences and CRLF', () => {
    const raw = `\u001b[?9001h\u001b[2J\u001b]0;C:\\bash.exe\u0007hi\r\nthere\u001b[0m\r\n`
    expect(plainTerminalText(raw)).toBe('hi\nthere\n')
  })

  it('runs bash with no profile and no rc', () => {
    expect(windowsShellArgv('echo hi')).toEqual(['--noprofile', '--norc', '-c', 'echo hi'])
  })
})

/**
 * A stand-in for `omnis-native-helper.exe --pty -- <program> <args>` as T-400 documents it: the
 * first stdout line is `{"pty_pid":N}`, then the terminal output with ConPTY's control sequences
 * and CRLF, and the exit code is the child's. It records its argv and runs the `-c` command in sh.
 */
function fakeHelper(dir: string, options: { pidLine?: boolean } = {}): string {
  const file = path.join(dir, 'fake-helper.mjs')
  writeFileSync(
    file,
    `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
writeFileSync(${JSON.stringify(path.join(dir, 'argv.json'))}, JSON.stringify(args))
if (${options.pidLine === false ? 'false' : 'true'}) process.stdout.write(JSON.stringify({ pty_pid: process.pid }) + '\\n')
const command = args[args.indexOf('-c') + 1]
const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' })
const text = (run.stdout + run.stderr).replace(/\\n/g, '\\r\\n')
process.stdout.write('\\u001b[?9001h\\u001b]0;bash\\u0007' + text + '\\u001b[0m')
process.exit(run.status ?? 1)
`,
    { mode: 0o755 },
  )
  return file
}

function shellArgs(dir: string, command: string, extra: Partial<ShellArgs> = {}): ShellArgs {
  return { command, cwd: dir, timeout_ms: 5000, background: false, network: false, ...extra }
}

function winCall(extra: Partial<ShellCall>): ShellCall {
  // These test spawning on Windows, not policy: the base grant, with the whole disk as the root.
  return { dryRun: false, idempotencyKey: createId('shell'), os: 'win32', grant: testGrant({ tier: 2, method: 'notify', roots: ['/'] }), ...extra }
}

describe('dev.shell.run on Windows (Git Bash through the helper ConPTY)', () => {
  it('runs the command through the helper, takes the pid from stdout, and reports plain text and the exit code', async () => {
    const dir = scratch()
    const helper = fakeHelper(dir)
    const result = await executeShell(shellArgs(dir, 'printf "a\\nb\\n"; exit 3'), winCall({ helper, shell: '/bin/sh' }))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ stdout: 'a\nb\n', stderr: '', exit_code: 3 })
    expect(JSON.parse(readFileSync(path.join(dir, 'argv.json'), 'utf8'))).toEqual([
      '--pty',
      '--',
      '/bin/sh',
      '--noprofile',
      '--norc',
      '-c',
      'printf "a\\nb\\n"; exit 3',
    ])
  })

  it('streams output without the pid line', async () => {
    const dir = scratch()
    const events: string[] = []
    await executeShell(shellArgs(dir, 'echo streamed'), winCall({ helper: fakeHelper(dir), shell: '/bin/sh', onStream: (event) => events.push(event.chunk) }))
    expect(events.join('')).toBe('streamed\n')
  })

  it('background returns the shell pid the helper reported', async () => {
    const dir = scratch()
    const result = await executeShell(shellArgs(dir, 'true', { background: true }), winCall({ helper: fakeHelper(dir), shell: '/bin/sh' }))
    expect(result.ok).toBe(true)
    expect(result.undo_handle).toMatch(/^pgid:\d+$/)
  })

  it('a helper that never reports a pid does not hang the call', async () => {
    const dir = scratch()
    const result = await executeShell(shellArgs(dir, 'echo x'), winCall({ helper: fakeHelper(dir, { pidLine: false }), shell: '/bin/sh' }))
    expect(result.ok).toBe(true)
    expect((result.after as { exit_code: number }).exit_code).toBe(0)
  })

  it('without Git Bash it is E_UNSUPPORTED with an install hint, and nothing starts', async () => {
    const dir = scratch()
    const helper = fakeHelper(dir)
    const result = await executeShell(shellArgs(dir, 'echo x'), winCall({ helper, platform: win({ ProgramFiles: 'C:\\Program Files', PATH: 'C:\\tools' }), exists: () => false }))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('Git for Windows')
    expect(result.error?.explanation).toContain('winget install --id Git.Git')
    expect(() => readFileSync(path.join(dir, 'argv.json'))).toThrow()
  })

  it('without the helper it is E_UNSUPPORTED naming OMNIS_NATIVE_HELPER (there is no python fallback)', async () => {
    const dir = scratch()
    const previous = { native: process.env.OMNIS_NATIVE_HELPER, legacy: process.env.OMNIS_MACOS_HELPER }
    delete process.env.OMNIS_NATIVE_HELPER
    delete process.env.OMNIS_MACOS_HELPER
    try {
      const result = await executeShell(shellArgs(dir, 'echo x'), winCall({ shell: '/bin/sh' }))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('OMNIS_NATIVE_HELPER')
    } finally {
      if (previous.native !== undefined) process.env.OMNIS_NATIVE_HELPER = previous.native
      if (previous.legacy !== undefined) process.env.OMNIS_MACOS_HELPER = previous.legacy
    }
  })

  it('the command policy still refuses before any spawn', async () => {
    const dir = scratch()
    const result = await executeShell(shellArgs(dir, 'echo "unclosed'), winCall({ helper: fakeHelper(dir), shell: '/bin/sh' }))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(() => readFileSync(path.join(dir, 'argv.json'))).toThrow()
  })
})
