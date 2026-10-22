import { accessSync, constants, statSync } from 'node:fs'
import { currentPlatform, pathFor, type PlatformInfo } from './info.js'

export interface WhichDeps {
  /** True when `file` exists and can be run. */
  isFile?: (file: string) => boolean
}

function defaultIsFile(file: string, os: PlatformInfo['os']): boolean {
  try {
    if (!statSync(file).isFile()) return false
    if (os === 'win32') return true
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** The extensions Windows tries for a bare command name, from `PATHEXT` (lower case, with the dot). */
export function pathExtensions(info: PlatformInfo = currentPlatform()): string[] {
  const raw = info.env.PATHEXT ?? info.env.Pathext ?? '.COM;.EXE;.BAT;.CMD'
  return raw
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1)
}

/**
 * Every file a command name can mean, in lookup order. On Windows a name with no extension is
 * tried with each `PATHEXT` entry (`es` finds `es.exe`); a name that already ends in one is tried
 * as given. A name with a directory part is not searched on PATH. Unix tries the name as is.
 */
export function executableCandidates(name: string, info: PlatformInfo = currentPlatform()): string[] {
  const p = pathFor(info)
  let names = [name]
  if (info.os === 'win32') {
    const lower = name.toLowerCase()
    const exts = pathExtensions(info)
    names = exts.some((ext) => lower.endsWith(ext)) ? [name] : exts.map((ext) => `${name}${ext}`)
  }
  const hasDir = name.includes('/') || (info.os === 'win32' && name.includes('\\'))
  if (hasDir) return names
  const separator = info.os === 'win32' ? ';' : ':'
  const dirs = (info.env.PATH ?? info.env.Path ?? '').split(separator).filter((dir) => dir !== '')
  return dirs.flatMap((dir) => names.map((candidate) => p.join(dir.replace(/^"|"$/g, ''), candidate)))
}

/** The first runnable file for `name` on PATH, or undefined. */
export function which(name: string, info: PlatformInfo = currentPlatform(), deps: WhichDeps = {}): string | undefined {
  const isFile = deps.isFile ?? ((file: string) => defaultIsFile(file, info.os))
  return executableCandidates(name, info).find((candidate) => isFile(candidate))
}
