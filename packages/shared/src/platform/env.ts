import { currentPlatform, type PlatformInfo } from './info.js'

/** Variables a helper child needs on Windows: without `SystemRoot` most Win32 calls fail to start. */
const WINDOWS_HELPER_ENV = ['SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'PATHEXT', 'ComSpec']

/** Install locations tool servers use to find Edge, Chrome and LibreOffice. Not given to the helper. */
const WINDOWS_PROGRAM_DIRS = ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']

/**
 * Session variables the Linux native helper needs (D-Bus, display, desktop, XDG dirs). Without them
 * most helper groups degrade to E_UNSUPPORTED. None of them is a secret.
 */
const LINUX_HELPER_ENV = [
  'HOME',
  'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XDG_SESSION_TYPE',
  'XDG_CURRENT_DESKTOP',
  'XDG_DATA_DIRS',
  'XDG_DATA_HOME',
]

/**
 * The PATH for helper children. macOS keeps `/usr/bin:/bin` (unchanged); Linux adds
 * `/usr/local/bin`; Windows is `%SystemRoot%\System32;%SystemRoot%`.
 */
export function defaultSearchPath(info: PlatformInfo = currentPlatform()): string {
  switch (info.os) {
    case 'darwin':
      return '/usr/bin:/bin'
    case 'linux':
      return '/usr/bin:/bin:/usr/local/bin'
    case 'win32': {
      const root = info.env.SystemRoot ?? info.env.SYSTEMROOT ?? 'C:\\Windows'
      return `${root}\\System32;${root}`
    }
  }
}

/**
 * Environment for a helper child (ADR-0010 §5): the default PATH, plus the Windows variables
 * or the Linux session variables the OS needs. No secret and nothing else from the parent: `extra` is the caller's explicit addition.
 */
export function baseEnv(extra: NodeJS.ProcessEnv = {}, info: PlatformInfo = currentPlatform()): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: defaultSearchPath(info) }
  if (info.os === 'win32') {
    for (const name of WINDOWS_HELPER_ENV) {
      const value = info.env[name]
      if (value !== undefined) env[name] = value
    }
  }
  if (info.os === 'linux') {
    for (const name of LINUX_HELPER_ENV) {
      const value = info.env[name]
      if (value !== undefined) env[name] = value
    }
  }
  return { ...env, ...extra }
}

/** Drops undefined values: a `Record<string, string>` for APIs that take one. */
export function definedOnly(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) if (value !== undefined) out[name] = value
  return out
}

/**
 * The allowlist the launcher copies from omnisd's environment into a tool server's. A tool
 * server does not inherit omnisd's secrets by default.
 */
export function childEnvNames(info: PlatformInfo = currentPlatform()): string[] {
  switch (info.os) {
    case 'darwin':
      return ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL']
    case 'linux':
      return [
        'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL',
        'XDG_RUNTIME_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME',
        'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS',
      ]
    case 'win32':
      return [
        'PATH', 'USERNAME', 'HOMEDRIVE', 'HOMEPATH', 'LANG',
        ...WINDOWS_HELPER_ENV,
        ...WINDOWS_PROGRAM_DIRS,
      ]
  }
}

/** `OMNIS_NATIVE_HELPER`, with `OMNIS_MACOS_HELPER` kept as an alias. Undefined when neither is set. */
export function helperBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const native = env.OMNIS_NATIVE_HELPER
  if (native) return native
  const legacy = env.OMNIS_MACOS_HELPER
  return legacy ? legacy : undefined
}

export const HELPER_ENV_NAMES = ['OMNIS_NATIVE_HELPER', 'OMNIS_MACOS_HELPER'] as const

/** Whether `name` is satisfied by `env`; the two helper names satisfy each other. */
export function envNameIsSet(name: string, env: NodeJS.ProcessEnv): boolean {
  if ((HELPER_ENV_NAMES as readonly string[]).includes(name)) return helperBinary(env) !== undefined
  return Boolean(env[name])
}
