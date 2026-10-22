import { execFile } from 'node:child_process'
import { baseEnv, createHelperCall, currentPlatform, helperBinary, type HelperCall, type PlatformOs } from '@omnis/shared/platform'
import { PortUnavailableError, type OpenerPort } from './ports.js'

/** Only the schemes `parseMeetingLink` can produce are handed to the OS. */
const SCHEMES = new Set(['zoommtg:', 'msteams:', 'https:'])
const OPEN_TIMEOUT_MS = 10_000

/** The desktop session variables xdg-open needs to find the default handler. */
const SESSION_ENV = [
  'HOME',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
  'XDG_CURRENT_DESKTOP',
  'XDG_SESSION_TYPE',
  'DBUS_SESSION_BUS_ADDRESS',
  'BROWSER',
]

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
  callback: (error: (Error & { code?: string | number | null }) | null) => void,
) => void

export interface XdgOpenerOptions {
  exec?: ExecFileLike
  /** Where the session variables come from. Default: the process environment. */
  env?: NodeJS.ProcessEnv
}

function refusal(url: string): PortUnavailableError | undefined {
  let scheme: string
  try {
    scheme = new URL(url).protocol
  } catch {
    return new PortUnavailableError('opener', 'the opener refused a link that is not a URL')
  }
  if (!SCHEMES.has(scheme)) {
    return new PortUnavailableError('opener', `the opener only opens zoommtg, msteams and https links, not ${scheme.replace(':', '')}`)
  }
  return undefined
}

/**
 * Linux opener: `xdg-open <url>` with an argv (no shell), for zoommtg://, msteams:// and https
 * meeting URLs. A meeting link carries a passcode, so no error text from here ever includes it.
 * xdg-open exits 0 once the handler was started; it cannot say whether the call was joined,
 * which the join flow checks afterwards from the app's own controls.
 */
export function createXdgOpener(options: XdgOpenerOptions = {}): OpenerPort {
  const exec: ExecFileLike =
    options.exec ?? ((file, args, opts, callback) => void execFile(file, [...args], opts, (error) => callback(error)))
  const source = options.env ?? process.env
  return {
    open(url) {
      let scheme: string
      try {
        scheme = new URL(url).protocol
      } catch {
        return Promise.reject(new PortUnavailableError('opener', 'the opener refused a link that is not a URL'))
      }
      if (!SCHEMES.has(scheme)) {
        return Promise.reject(
          new PortUnavailableError('opener', `the opener only opens zoommtg, msteams and https links, not ${scheme.replace(':', '')}`),
        )
      }
      const env = baseEnv()
      for (const name of SESSION_ENV) {
        const value = source[name]
        if (value !== undefined) env[name] = value
      }
      return new Promise<void>((resolve, reject) => {
        exec('xdg-open', [url], { timeout: OPEN_TIMEOUT_MS, env }, (error) => {
          if (!error) return resolve()
          if (error.code === 'ENOENT') {
            return reject(new PortUnavailableError('opener', 'xdg-open is not installed, so meeting links cannot be opened: install xdg-utils'))
          }
          reject(
            new PortUnavailableError(
              'opener',
              'xdg-open could not hand the link to an application: no handler is registered for this link type, or there is no desktop session',
            ),
          )
        })
      })
    },
  }
}

/**
 * macOS opener: `open <url>` with an argv (no shell). The same scheme allowlist and the same rule
 * that no error text carries the link.
 */
export function createMacOpener(options: { exec?: ExecFileLike } = {}): OpenerPort {
  const exec: ExecFileLike =
    options.exec ?? ((file, args, opts, callback) => void execFile(file, [...args], opts, (error) => callback(error)))
  return {
    open(url) {
      const refused = refusal(url)
      if (refused) return Promise.reject(refused)
      return new Promise<void>((resolve, reject) => {
        exec('open', ['--', url], { timeout: OPEN_TIMEOUT_MS, env: baseEnv() }, (error) => {
          if (!error) return resolve()
          reject(new PortUnavailableError('opener', 'open could not hand the link to an application: no handler is registered for this link type'))
        })
      })
    },
  }
}

/**
 * Windows opener: the helper's `apps.open_url` (`ShellExecuteExW`). The helper enforces the same
 * three schemes again; its replies never echo the link, and neither does anything here.
 */
export function createWindowsOpener(options: { call: HelperCall }): OpenerPort {
  return {
    async open(url) {
      const refused = refusal(url)
      if (refused) throw refused
      const result = await options.call('apps.open_url', { url }, AbortSignal.timeout(OPEN_TIMEOUT_MS))
      if (result.ok) return
      throw new PortUnavailableError(
        'opener',
        result.failure.code === 'E_DENIED'
          ? 'Windows refused to open the link: no handler is registered for this link type'
          : 'the native helper could not open the link, so meeting links cannot be opened',
      )
    },
  }
}

export interface OpenerEnv {
  helper?: string | undefined
}

/** The opener for this OS: `open` on macOS, `xdg-open` on Linux, the helper on Windows. */
export function openerFor(os: PlatformOs = currentPlatform().os, env: OpenerEnv = { helper: helperBinary() }): OpenerPort {
  if (os === 'darwin') return createMacOpener()
  if (os === 'linux') return createXdgOpener()
  if (env.helper === undefined) {
    return {
      open: async () => {
        throw new PortUnavailableError('opener', 'the native helper is not configured (OMNIS_NATIVE_HELPER), so meeting links cannot be opened')
      },
    }
  }
  return createWindowsOpener({ call: createHelperCall(env.helper) })
}
