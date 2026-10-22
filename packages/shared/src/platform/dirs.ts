import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { currentPlatform, pathFor, type PlatformInfo } from './info.js'
import { dataTokenName, expandHome, isAbsolutePath, knownFolders, knownTokenName, type KnownFolderDeps } from './paths.js'

/** The per-user runtime directory could not be created or is not ours alone. */
export class RuntimeDirError extends Error {
  readonly code = 'E_RUNTIME_DIR'
  constructor(message: string) {
    super(message)
    this.name = 'RuntimeDirError'
  }
}

function envPath(info: PlatformInfo, name: string): string | undefined {
  const value = info.env[name]
  return value !== undefined && value !== '' ? value : undefined
}

/**
 * Where omnisd keeps its ledger and stores (ADR-0010 §2). `OMNIS_DATA_DIR` always wins.
 * An `XDG_*` value must be absolute, as the XDG spec requires.
 */
export function dataDir(info: PlatformInfo = currentPlatform()): string {
  const override = envPath(info, 'OMNIS_DATA_DIR')
  if (override) return override
  const p = pathFor(info)
  switch (info.os) {
    case 'darwin':
      return p.join(info.homedir, '.omnis')
    case 'linux': {
      const xdg = envPath(info, 'XDG_DATA_HOME')
      const base = xdg && isAbsolutePath(xdg, info) ? xdg : p.join(info.homedir, '.local', 'share')
      return p.join(base, 'omnis')
    }
    case 'win32': {
      const local = envPath(info, 'LOCALAPPDATA') ?? p.join(info.homedir, 'AppData', 'Local')
      return p.join(local, 'Omnis')
    }
  }
}

/** The runtime directory path, without touching the disk. See `runtimeDir` for the checked one. */
export function runtimeDirPath(info: PlatformInfo = currentPlatform()): string {
  const override = envPath(info, 'OMNIS_RUNTIME_DIR')
  if (override) return override
  const p = pathFor(info)
  switch (info.os) {
    case 'darwin':
      // os.tmpdir() is per-user on macOS, so another user cannot pre-create it.
      return p.join(info.tmpdir ?? '/tmp', 'omnis')
    case 'linux': {
      const xdg = envPath(info, 'XDG_RUNTIME_DIR')
      if (xdg && isAbsolutePath(xdg, info)) return p.join(xdg, 'omnis')
      // Fixed /tmp, not TMPDIR: the name is per-uid and the owner check below is what makes it safe.
      return p.join('/tmp', `omnis-${info.uid ?? info.username}`)
    }
    case 'win32': {
      const local = envPath(info, 'LOCALAPPDATA') ?? p.join(info.homedir, 'AppData', 'Local')
      return p.join(local, 'Omnis', 'run')
    }
  }
}

/**
 * Creates the runtime directory with mode 0700 and checks it is ours alone: a pre-created or
 * symlinked directory would let someone else hold or release the input lock. Windows relies on
 * the ACL of `%LOCALAPPDATA%`, which is per-user.
 */
export function runtimeDir(info: PlatformInfo = currentPlatform()): string {
  return ensureOwnerOnlyDir(runtimeDirPath(info), info)
}

/** Creates `dir` (0700) and verifies owner and mode on Unix. Returns `dir`. */
export function ensureOwnerOnlyDir(dir: string, info: PlatformInfo = currentPlatform()): string {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  } catch {
    throw new RuntimeDirError('the per-user runtime directory could not be created')
  }
  if (info.os === 'win32') return dir
  const refuse = (why: string): never => {
    throw new RuntimeDirError(`the per-user runtime directory ${why}`)
  }
  // lstat, not stat: a symlink in the temp dir is someone else's redirect.
  let stat = lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) refuse('is not a plain directory')
  if (info.uid !== undefined && stat.uid !== info.uid) refuse('is owned by another user')
  if ((stat.mode & 0o077) !== 0) {
    // Ours but loose (an old umask): tighten, then trust only what we re-read.
    chmodSync(dir, 0o700)
    stat = lstatSync(dir)
    if ((stat.mode & 0o077) !== 0) refuse('is accessible to group or others')
  }
  return dir
}

/**
 * IPC endpoint `name` (`omnisd`, `bridge`): `<runtime>/<name>.sock` on Unix, a named pipe on Windows.
 * `runtime` is for tests; by default it is `runtimeDirPath(info)`.
 */
export function ipcAddress(name: string, info: PlatformInfo = currentPlatform(), runtime?: string): string {
  if (info.os === 'win32') {
    const user = info.username.replace(/[^A-Za-z0-9_-]/g, '_')
    return `\\\\.\\pipe\\omnis-${user}-${name}`
  }
  return pathFor(info).join(runtime ?? runtimeDirPath(info), `${name}.sock`)
}

/** A binary's file name on this OS (`.exe` on Windows). */
export function executableName(name: string, info: PlatformInfo = currentPlatform()): string {
  return info.os === 'win32' && !name.toLowerCase().endsWith('.exe') ? `${name}.exe` : name
}

/**
 * Resolves a manifest root: `known:` (Desktop, Documents, Downloads), `data:<name>` (a folder under
 * `dataDir()`, so no `~/.omnis` literal is needed on Linux and Windows), `~`, `~/x`, or an absolute
 * path (returned as is).
 */
export function resolveRoot(value: string, info: PlatformInfo = currentPlatform(), deps: KnownFolderDeps = {}): string {
  const known = knownTokenName(value)
  if (known) return knownFolders(info, deps)[known]
  const data = dataTokenName(value)
  if (data) return pathFor(info).join(dataDir(info), data)
  return expandHome(value, info)
}
