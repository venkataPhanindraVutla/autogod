import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { currentPlatform, type PlatformInfo } from '@omnis/shared/platform'

export interface SofficeRequest {
  inputPath: string
  outDir: string
  timeoutMs: number
  signal?: AbortSignal | undefined
}

export interface SofficeResult {
  exitCode: number
}

/** The seam tests fake. The real one shells out to LibreOffice with fixed arguments only. */
export interface SofficeExecutor {
  run(request: SofficeRequest): Promise<SofficeResult>
}

export class SofficeUnavailable extends Error {
  constructor() {
    super('soffice was not found')
    this.name = 'SofficeUnavailable'
  }
}

export class SofficeTimeout extends Error {
  constructor() {
    super('soffice timed out')
    this.name = 'SofficeTimeout'
  }
}

const MAC_BINARY = '/Applications/LibreOffice.app/Contents/MacOS/soffice'

/**
 * Where LibreOffice may be, in the order tried: the PATH names first, then the standard install
 * location of the OS. On Windows that is `%ProgramFiles%\\LibreOffice\\program\\soffice.exe` (and the
 * x86 program directory); `soffice` alone also works there when the install directory is on PATH.
 */
export function sofficeCandidates(
  info: PlatformInfo = currentPlatform(),
  exists: (file: string) => Promise<boolean> = fileExists,
): Promise<string[]> {
  return (async () => {
    const list = ['soffice', 'libreoffice']
    if (info.os === 'darwin') {
      if (await exists(MAC_BINARY)) list.push(MAC_BINARY)
    } else if (info.os === 'win32') {
      for (const name of ['ProgramFiles', 'ProgramFiles(x86)']) {
        const root = info.env[name]
        if (root === undefined || root === '') continue
        const file = path.win32.join(root, 'LibreOffice', 'program', 'soffice.exe')
        if (await exists(file)) list.push(file)
      }
    }
    return list
  })()
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    // Not installed in the standard location; PATH names are still tried.
    return false
  }
}

function execute(binary: string, args: string[], request: SofficeRequest): Promise<SofficeResult> {
  return new Promise((resolve, reject) => {
    execFile(
      binary,
      args,
      { timeout: request.timeoutMs, signal: request.signal, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error) => {
        if (!error) return resolve({ exitCode: 0 })
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: string | number }
        if (e.code === 'ENOENT') return reject(new SofficeUnavailable())
        if (e.killed) return reject(new SofficeTimeout())
        if (typeof e.code === 'number') return resolve({ exitCode: e.code })
        return reject(error)
      },
    )
  })
}

/** `-env:UserInstallation=` takes a file URL; `pathToFileURL` builds a correct one on every OS (spaces, drive letters). */
export function userInstallationArg(profile: string, windows?: boolean): string {
  return `-env:UserInstallation=${pathToFileURL(profile, windows === undefined ? {} : { windows }).href}`
}

export function createSofficeExecutor(): SofficeExecutor {
  return {
    async run(request) {
      // A throwaway profile keeps the run from touching or locking the user's LibreOffice profile.
      const profile = path.join(path.dirname(request.outDir), 'lo-profile')
      const args = [
        userInstallationArg(profile),
        '--headless',
        '--norestore',
        '--convert-to',
        'xlsx:Calc MS Excel 2007 XML',
        '--outdir',
        request.outDir,
        request.inputPath,
      ]
      for (const binary of await sofficeCandidates()) {
        try {
          return await execute(binary, args, request)
        } catch (error) {
          if (!(error instanceof SofficeUnavailable)) throw error
        }
      }
      throw new SofficeUnavailable()
    },
  }
}
