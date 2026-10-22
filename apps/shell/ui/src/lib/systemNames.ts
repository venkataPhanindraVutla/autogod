/**
 * Words that name the machine and its secret store, so the UI never says "Keychain" or "this Mac"
 * on a PC. Detection reads the webview's `navigator` only in a real browser window; anywhere else
 * (tests, server rendering) it answers macOS, which keeps the shipped strings unchanged there.
 */
export type SystemOs = 'darwin' | 'linux' | 'win32'

export interface SystemNames {
  os: SystemOs
  /** The OS name: macOS, Windows or Linux. */
  osName: string
  /** The secret store: Keychain, Credential Manager or Secret Service. */
  keychain: string
  /** "this Mac", "this PC" or "this computer". */
  thisDevice: string
  /** "your Mac", "your PC" or "your computer". */
  yourDevice: string
}

const NAMES: Readonly<Record<SystemOs, SystemNames>> = {
  darwin: { os: 'darwin', osName: 'macOS', keychain: 'Keychain', thisDevice: 'this Mac', yourDevice: 'your Mac' },
  win32: { os: 'win32', osName: 'Windows', keychain: 'Credential Manager', thisDevice: 'this PC', yourDevice: 'your PC' },
  linux: { os: 'linux', osName: 'Linux', keychain: 'Secret Service', thisDevice: 'this computer', yourDevice: 'your computer' },
}

interface NavigatorLike {
  platform?: string
  userAgent?: string
  userAgentData?: { platform?: string }
}

/** The OS a navigator describes. Unknown values are macOS, the default of the shipped strings. */
export function detectOs(nav: NavigatorLike | undefined = browserNavigator()): SystemOs {
  if (!nav) return 'darwin'
  const text = `${nav.userAgentData?.platform ?? ''} ${nav.platform ?? ''} ${nav.userAgent ?? ''}`
  if (/win/i.test(text) && !/darwin/i.test(text)) return 'win32'
  if (/mac|iphone|ipad/i.test(text)) return 'darwin'
  if (/linux|x11|cros/i.test(text)) return 'linux'
  return 'darwin'
}

function browserNavigator(): NavigatorLike | undefined {
  const scope = globalThis as { window?: { navigator?: NavigatorLike } }
  return scope.window?.navigator
}

export function systemNames(os: SystemOs = detectOs()): SystemNames {
  return NAMES[os]
}
