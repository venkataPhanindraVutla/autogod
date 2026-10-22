import { homedir, tmpdir, userInfo } from 'node:os'
import path from 'node:path'

export type PlatformOs = 'darwin' | 'linux' | 'win32'

/**
 * Everything the platform functions read from the machine. Tests inject one,
 * which is how Windows and Linux cases run on a Mac.
 */
export interface PlatformInfo {
  os: PlatformOs
  env: Readonly<Record<string, string | undefined>>
  homedir: string
  /** `os.tmpdir()`. Only macOS uses it (its runtime dir is per-user already). */
  tmpdir?: string
  /** Absent on Windows. */
  uid?: number
  username: string
}

function osOf(platform: NodeJS.Platform): PlatformOs {
  // Other Unixes behave like Linux for every rule in this layer.
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

export function currentPlatform(): PlatformInfo {
  let username = process.env.USER ?? process.env.USERNAME ?? ''
  if (username === '') {
    try {
      username = userInfo().username
    } catch {
      username = 'user'
    }
  }
  return {
    os: osOf(process.platform),
    env: process.env,
    homedir: homedir(),
    tmpdir: tmpdir(),
    ...(typeof process.getuid === 'function' ? { uid: process.getuid() } : {}),
    username,
  }
}

/** The `node:path` flavour for a platform, so a Windows case computes Windows paths on a Mac. */
export function pathFor(info: PlatformInfo): path.PlatformPath {
  return info.os === 'win32' ? path.win32 : path.posix
}
