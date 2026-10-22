import { mkdtempSync, rmSync, statSync, symlinkSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import {
  baseEnv,
  childEnvNames,
  currentPlatform,
  dataDir,
  defaultSearchPath,
  ensureOwnerOnlyDir,
  envNameIsSet,
  executableName,
  expandHome,
  helperBinary,
  ipcAddress,
  isAbsolutePath,
  isRootedPath,
  killTree,
  knownFolders,
  parseProcStatPgid,
  processGroupOf,
  resolveRoot,
  isDataToken,
  runtimeDir,
  runtimeDirPath,
  RuntimeDirError,
  type PlatformInfo,
  type PlatformOs,
} from './index.js'

interface ContractCase {
  fn: string
  os: PlatformOs
  home?: string
  tmpdir?: string
  uid?: number
  username?: string
  env?: Record<string, string>
  runtime?: string
  args?: string[]
  expect: unknown
}

const contract = JSON.parse(
  readFileSync(path.resolve(import.meta.dirname, '../../../platform-rs/tests/contract.json'), 'utf8'),
) as { cases: ContractCase[] }

function infoOf(c: Pick<ContractCase, 'os' | 'home' | 'tmpdir' | 'uid' | 'username' | 'env'>): PlatformInfo {
  return {
    os: c.os,
    env: c.env ?? {},
    homedir: c.home ?? (c.os === 'win32' ? 'C:\\Users\\Ana' : '/home/ana'),
    ...(c.tmpdir !== undefined ? { tmpdir: c.tmpdir } : {}),
    ...(c.uid !== undefined ? { uid: c.uid } : {}),
    username: c.username ?? 'ana',
  }
}

describe('T-403 shared platform contract (platform-rs/tests/contract.json)', () => {
  it('loads cases', () => {
    expect(contract.cases.length).toBeGreaterThan(20)
  })
  for (const [i, c] of contract.cases.entries()) {
    it(`#${i} ${c.fn} on ${c.os}: ${JSON.stringify(c.args ?? c.env ?? {})}`, () => {
      const info = infoOf(c)
      switch (c.fn) {
        case 'data_dir':
          expect(dataDir(info)).toBe(c.expect)
          break
        case 'runtime_dir':
          expect(runtimeDirPath(info)).toBe(c.expect)
          break
        case 'ipc_address':
          expect(ipcAddress(c.args![0]!, info, c.runtime)).toBe(c.expect)
          break
        case 'is_absolute':
          expect(isAbsolutePath(c.args![0]!, info)).toBe(c.expect)
          break
        case 'executable_name':
          expect(executableName(c.args![0]!, info)).toBe(c.expect)
          break
        default:
          throw new Error(`unknown contract fn ${c.fn}`)
      }
    })
  }
})

describe('T-403 platform layer beyond the contract', () => {
  const linux: PlatformInfo = { os: 'linux', env: {}, homedir: '/home/ana', uid: 1000, username: 'ana' }
  const win: PlatformInfo = {
    os: 'win32',
    env: { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Ana', LOCALAPPDATA: 'C:\\Users\\Ana\\AppData\\Local', PATHEXT: '.EXE', SECRET: 'x' },
    homedir: 'C:\\Users\\Ana',
    username: 'Ana',
  }
  const mac: PlatformInfo = { os: 'darwin', env: { HOME: '/Users/ana' }, homedir: '/Users/ana', tmpdir: '/var/folders/T', uid: 501, username: 'ana' }

  it('ipc address on Unix lives under the runtime dir', () => {
    expect(ipcAddress('omnisd', mac)).toBe('/var/folders/T/omnis/omnisd.sock')
    expect(ipcAddress('bridge', { ...linux, env: { XDG_RUNTIME_DIR: '/run/user/1000' } })).toBe('/run/user/1000/omnis/bridge.sock')
  })

  it('isRootedPath rejects a path of either OS, isAbsolutePath only the OS rule', () => {
    expect(isRootedPath('/x')).toBe(true)
    expect(isRootedPath('\\x')).toBe(true)
    expect(isRootedPath('C:x')).toBe(true)
    expect(isRootedPath('x/y')).toBe(false)
    expect(isAbsolutePath('C:\\x', linux)).toBe(false)
  })

  it('expandHome handles ~, ~/x and Windows ~\\x', () => {
    expect(expandHome('~', linux)).toBe('/home/ana')
    expect(expandHome('~/a/b', linux)).toBe('/home/ana/a/b')
    expect(expandHome('~\\a', win)).toBe('C:\\Users\\Ana\\a')
    expect(expandHome('/x', linux)).toBe('/x')
    expect(expandHome('~ana/x', linux)).toBe('~ana/x')
  })

  it('knownFolders: macOS, Windows and Linux with and without user-dirs.dirs', () => {
    expect(knownFolders(mac)).toEqual({ desktop: '/Users/ana/Desktop', documents: '/Users/ana/Documents', downloads: '/Users/ana/Downloads' })
    expect(knownFolders(win)).toEqual({ desktop: 'C:\\Users\\Ana\\Desktop', documents: 'C:\\Users\\Ana\\Documents', downloads: 'C:\\Users\\Ana\\Downloads' })
    expect(knownFolders(linux, { readUserDirs: () => undefined }).documents).toBe('/home/ana/Documents')
    const dirs = [
      '# comment',
      'XDG_DESKTOP_DIR="$HOME/Bureau"',
      'XDG_DOCUMENTS_DIR="/data/docs"',
      'XDG_DOWNLOAD_DIR="$HOME"',
      'XDG_MUSIC_DIR="$HOME/Musique"',
    ].join('\n')
    let asked = ''
    expect(knownFolders(linux, { readUserDirs: (file) => ((asked = file), dirs) })).toEqual({
      desktop: '/home/ana/Bureau',
      documents: '/data/docs',
      downloads: '/home/ana/Downloads',
    })
    expect(asked).toBe('/home/ana/.config/user-dirs.dirs')
  })

  it('resolveRoot resolves known: tokens and ~', () => {
    expect(resolveRoot('known:documents', mac)).toBe('/Users/ana/Documents')
    expect(resolveRoot('known:downloads', win)).toBe('C:\\Users\\Ana\\Downloads')
    expect(resolveRoot('~/x', mac)).toBe('/Users/ana/x')
    expect(resolveRoot('/abs', mac)).toBe('/abs')
  })

  it('resolveRoot resolves data: tokens under the data directory on every OS', () => {
    expect(resolveRoot('data:browser', mac)).toBe('/Users/ana/.omnis/browser')
    expect(resolveRoot('data:browser', linux)).toBe('/home/ana/.local/share/omnis/browser')
    expect(resolveRoot('data:browser', win)).toBe('C:\\Users\\Ana\\AppData\\Local\\Omnis\\browser')
    expect(resolveRoot('data:browser', { ...linux, env: { OMNIS_DATA_DIR: '/srv/omnis' } })).toBe('/srv/omnis/browser')
    // Not a token: no slash or dot-dot can get through the name.
    expect(isDataToken('data:browser')).toBe(true)
    for (const bad of ['data:', 'data:../x', 'data:a/b', 'data:.hidden', 'Data:x']) expect(isDataToken(bad), bad).toBe(false)
  })

  it('defaultSearchPath per platform', () => {
    expect(defaultSearchPath(mac)).toBe('/usr/bin:/bin')
    expect(defaultSearchPath(linux)).toBe('/usr/bin:/bin:/usr/local/bin')
    expect(defaultSearchPath(win)).toBe('C:\\Windows\\System32;C:\\Windows')
  })

  it('baseEnv: macOS is just PATH, Windows adds only the allowlisted variables', () => {
    expect(baseEnv({}, mac)).toEqual({ PATH: '/usr/bin:/bin' })
    expect(baseEnv({ OMNIS_X: '1' }, linux)).toEqual({ PATH: '/usr/bin:/bin:/usr/local/bin', OMNIS_X: '1' })
    const env = baseEnv({ A: 'b' }, win)
    expect(env).toMatchObject({ SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Ana', PATHEXT: '.EXE', A: 'b' })
    expect(env.SECRET).toBeUndefined()
  })

  it('baseEnv: Linux passes the session variables the native helper needs, and nothing else', () => {
    const session = {
      ...linux,
      env: {
        HOME: '/home/ana',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        DISPLAY: ':0',
        WAYLAND_DISPLAY: 'wayland-0',
        XDG_SESSION_TYPE: 'wayland',
        XDG_CURRENT_DESKTOP: 'GNOME',
        XDG_DATA_DIRS: '/usr/share',
        XDG_DATA_HOME: '/home/ana/.local/share',
        ANTHROPIC_API_KEY: 'sk-secret',
      },
    }
    const env = baseEnv({}, session)
    expect(Object.keys(env).sort()).toEqual(
      ['DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'HOME', 'PATH', 'WAYLAND_DISPLAY', 'XDG_CURRENT_DESKTOP', 'XDG_DATA_DIRS', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR', 'XDG_SESSION_TYPE'],
    )
    expect(env.ANTHROPIC_API_KEY).toBeUndefined()
  })

  it('childEnvNames never lists a secret-looking name', () => {
    for (const info of [mac, linux, win]) {
      expect(childEnvNames(info)).toContain('PATH')
      expect(childEnvNames(info).some((name) => /KEY|TOKEN|SECRET/i.test(name))).toBe(false)
    }
    expect(childEnvNames(mac)).toEqual(['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL'])
    // Windows tool servers find Edge, Chrome and LibreOffice under the program directories.
    expect(childEnvNames(win)).toEqual(expect.arrayContaining(['ProgramFiles', 'ProgramFiles(x86)']))
    // The helper's bare environment does not get them.
    expect(Object.keys(baseEnv({}, { ...win, env: { ProgramFiles: 'C:\\Program Files' } }))).not.toContain('ProgramFiles')
  })

  it('helperBinary prefers OMNIS_NATIVE_HELPER and falls back to the alias', () => {
    expect(helperBinary({})).toBeUndefined()
    expect(helperBinary({ OMNIS_MACOS_HELPER: '/a' })).toBe('/a')
    expect(helperBinary({ OMNIS_MACOS_HELPER: '/a', OMNIS_NATIVE_HELPER: '/b' })).toBe('/b')
    expect(helperBinary({ OMNIS_NATIVE_HELPER: '' })).toBeUndefined()
    expect(envNameIsSet('OMNIS_NATIVE_HELPER', { OMNIS_MACOS_HELPER: '/a' })).toBe(true)
    expect(envNameIsSet('OMNIS_MACOS_HELPER', { OMNIS_NATIVE_HELPER: '/a' })).toBe(true)
    expect(envNameIsSet('OMNIS_NATIVE_HELPER', {})).toBe(false)
    expect(envNameIsSet('FOO', { FOO: '1' })).toBe(true)
  })

  it('killTree: Unix signals the group then the pid; Windows runs taskkill /T /F', async () => {
    const calls: Array<[number, string]> = []
    await killTree(42, linux, { kill: (pid, signal) => void calls.push([pid, signal]) })
    expect(calls).toEqual([[-42, 'SIGKILL']])
    const fallback: number[] = []
    await killTree(42, mac, {
      kill: (pid) => {
        fallback.push(pid)
        if (pid < 0) throw new Error('ESRCH')
      },
    })
    expect(fallback).toEqual([-42, 42])
    await expect(killTree(42, linux, { kill: () => { throw new Error('ESRCH') } })).resolves.toBeUndefined()
    let seen: [string, string[]] | undefined
    await killTree(7, win, { execFile: (file, args, cb) => { seen = [file, args]; cb(null) } })
    expect(seen).toEqual(['taskkill', ['/T', '/F', '/PID', '7']])
  })

  it('processGroupOf reads /proc on Linux, ps on macOS, and refuses on Windows', async () => {
    expect(parseProcStatPgid('123 (my (weird) cmd) S 1 456 456 0 -1')).toBe(456)
    expect(parseProcStatPgid('garbage')).toBeUndefined()
    let file = ''
    await expect(
      processGroupOf(123, linux, { readFile: async (f) => ((file = f), '123 (node) S 1 123 123 0') }),
    ).resolves.toBe(123)
    expect(file).toBe('/proc/123/stat')
    await expect(processGroupOf(5, mac, { ps: async () => ' 77\n' })).resolves.toBe(77)
    await expect(processGroupOf(5, mac, { ps: async () => 'x' })).rejects.toThrow()
    await expect(processGroupOf(5, win)).rejects.toThrow()
  })

  it('the real process reports its own group on this OS', async () => {
    const here = currentPlatform()
    if (here.os === 'win32') return
    await expect(processGroupOf(process.pid)).resolves.toBeGreaterThan(1)
  })
})

describe('T-403 runtimeDir checks (real filesystem)', () => {
  const made: string[] = []
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const scratch = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'omnis-platform-'))
    made.push(dir)
    return dir
  }
  const here = currentPlatform()

  it.skipIf(here.os === 'win32')('creates the directory with mode 0700 and tightens a loose one', () => {
    const base = scratch()
    const info: PlatformInfo = { ...here, env: { OMNIS_RUNTIME_DIR: path.join(base, 'run') } }
    const dir = runtimeDir(info)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    chmodSync(dir, 0o755)
    runtimeDir(info)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
  })

  it.skipIf(here.os === 'win32')('refuses a symlink and a directory owned by someone else', () => {
    const base = scratch()
    const target = path.join(base, 'real')
    mkdirSync(target)
    const link = path.join(base, 'link')
    symlinkSync(target, link)
    expect(() => ensureOwnerOnlyDir(link, here)).toThrow(RuntimeDirError)
    const other: PlatformInfo = { ...here, uid: (here.uid ?? 0) + 1 }
    expect(() => ensureOwnerOnlyDir(target, other)).toThrow(/another user/)
  })
})
