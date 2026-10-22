import { readFileSync } from 'node:fs'
import { currentPlatform, pathFor, type PlatformInfo } from './info.js'

/**
 * Absolute on the target OS. On Windows that is a drive letter plus a separator, or a UNC prefix;
 * a root-relative `/Users/x` and a drive-relative `C:x` are not absolute there.
 */
export function isAbsolutePath(value: string, info: PlatformInfo = currentPlatform()): boolean {
  if (info.os === 'win32') return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/]/.test(value)
  return value.startsWith('/')
}

/**
 * Absolute under either OS's rules, or rooted at a separator. For guards that must reject a
 * path no matter which OS wrote it (a "relative path" argument, a shell word that looks like a path).
 */
export function isRootedPath(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value)
  )
}

/** `~` and `~/x` (`~\x` on Windows) to the home directory. Anything else is returned unchanged. */
export function expandHome(value: string, info: PlatformInfo = currentPlatform()): string {
  const p = pathFor(info)
  if (value === '~') return info.homedir
  if (value.startsWith('~/') || (info.os === 'win32' && value.startsWith('~\\'))) {
    return p.join(info.homedir, value.slice(2))
  }
  return value
}

export interface KnownFolders {
  desktop: string
  documents: string
  downloads: string
}

export type KnownFolderName = keyof KnownFolders

export interface KnownFolderDeps {
  /** Contents of `~/.config/user-dirs.dirs`, or undefined when absent. Default: read it from disk. */
  readUserDirs?: (file: string) => string | undefined
}

const XDG_KEYS: Record<KnownFolderName, string> = {
  desktop: 'XDG_DESKTOP_DIR',
  documents: 'XDG_DOCUMENTS_DIR',
  downloads: 'XDG_DOWNLOAD_DIR',
}
const FALLBACK_NAMES: Record<KnownFolderName, string> = {
  desktop: 'Desktop',
  documents: 'Documents',
  downloads: 'Downloads',
}

function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

/** Parses `XDG_X_DIR="$HOME/Y"` lines. Only `$HOME`-relative or absolute values are honoured. */
function parseUserDirs(text: string, info: PlatformInfo): Partial<Record<string, string>> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const match = /^\s*(XDG_[A-Z]+_DIR)\s*=\s*"([^"]*)"\s*$/.exec(line)
    if (!match) continue
    const raw = match[2]!
    const value = raw === '$HOME' ? info.homedir : raw.startsWith('$HOME/') ? pathFor(info).join(info.homedir, raw.slice(6)) : raw
    // A user-dirs entry equal to $HOME means "unset": the spec's way to disable a folder.
    if (isAbsolutePath(value, info) && value !== info.homedir) out[match[1]!] = value
  }
  return out
}

/**
 * Desktop, Documents and Downloads. macOS and Windows use the fixed names under the home
 * directory (`USERPROFILE` on Windows); Linux honours `user-dirs.dirs` and falls back to the same names.
 */
export function knownFolders(info: PlatformInfo = currentPlatform(), deps: KnownFolderDeps = {}): KnownFolders {
  const p = pathFor(info)
  const home = info.os === 'win32' ? (info.env.USERPROFILE ?? info.homedir) : info.homedir
  const result: KnownFolders = {
    desktop: p.join(home, FALLBACK_NAMES.desktop),
    documents: p.join(home, FALLBACK_NAMES.documents),
    downloads: p.join(home, FALLBACK_NAMES.downloads),
  }
  if (info.os !== 'linux') return result
  const configHome = info.env.XDG_CONFIG_HOME && isAbsolutePath(info.env.XDG_CONFIG_HOME, info) ? info.env.XDG_CONFIG_HOME : p.join(info.homedir, '.config')
  const text = (deps.readUserDirs ?? readIfPresent)(p.join(configHome, 'user-dirs.dirs'))
  if (text === undefined) return result
  const parsed = parseUserDirs(text, info)
  for (const name of Object.keys(result) as KnownFolderName[]) {
    const value = parsed[XDG_KEYS[name]]
    if (value !== undefined) result[name] = value
  }
  return result
}

const KNOWN_TOKEN = /^known:(desktop|documents|downloads)$/

/** `known:documents` and friends: manifest tokens for the default roots. */
export function isKnownFolderToken(value: string): boolean {
  return KNOWN_TOKEN.test(value)
}

/** `data:browser`: a folder named under the per-user data directory (`dirs.ts` resolves it). */
const DATA_TOKEN = /^data:([A-Za-z0-9][A-Za-z0-9._-]*)$/

export function isDataToken(value: string): boolean {
  return DATA_TOKEN.test(value)
}

/** The folder name of a `data:` token, or undefined. */
export function dataTokenName(value: string): string | undefined {
  return DATA_TOKEN.exec(value)?.[1]
}

/** The folder of a `known:` token, or undefined. */
export function knownTokenName(value: string): KnownFolderName | undefined {
  return KNOWN_TOKEN.exec(value)?.[1] as KnownFolderName | undefined
}
