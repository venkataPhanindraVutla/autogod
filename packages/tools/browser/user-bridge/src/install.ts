import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const HOST_NAME = 'com.omnis.bridge'
export const SECRET_REF = '{{cred:omnis-bridge}}'
export const BROWSERS = ['chrome', 'edge', 'chromium', 'brave'] as const
export type Browser = (typeof BROWSERS)[number]

const LINUX_PROFILE_DIR: Record<Browser, string> = {
  chrome: 'google-chrome',
  edge: 'microsoft-edge',
  chromium: 'chromium',
  brave: path.join('BraveSoftware', 'Brave-Browser'),
}

const EXTENSION_ID = /^[a-p]{32}$/

export class InstallError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InstallError'
  }
}

/** Where each browser looks for native host manifests, relative to the given home directory. */
export function hostManifestDir(browser: Browser, platform: NodeJS.Platform, home: string): string {
  if (platform === 'darwin') {
    // Chromium and Brave are installed from Linux packages first; macOS keeps Chrome and Edge.
    if (browser === 'chromium' || browser === 'brave') {
      throw new InstallError(`E_UNSUPPORTED: native host registration for ${browser} is implemented on Linux only`)
    }
    const base = path.join(home, 'Library', 'Application Support')
    return browser === 'chrome'
      ? path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts')
      : path.join(base, 'Microsoft Edge', 'NativeMessagingHosts')
  }
  if (platform === 'linux') {
    // `$XDG_CONFIG_HOME` is not read here: browsers look under `~/.config` for these manifests.
    const base = path.join(home, '.config')
    return path.join(base, LINUX_PROFILE_DIR[browser], 'NativeMessagingHosts')
  }
  // Windows registers hosts in the registry, not in a directory.
  throw new InstallError('E_UNSUPPORTED: native host registration on this OS needs a registry key and is not implemented')
}

export function hostManifest(options: { hostPath: string; extensionId: string }): Record<string, unknown> {
  if (!EXTENSION_ID.test(options.extensionId)) throw new InstallError('the extension id must be 32 letters a to p')
  if (!path.isAbsolute(options.hostPath)) throw new InstallError('the host path must be absolute')
  return {
    name: HOST_NAME,
    description: 'Omnis browser bridge',
    path: options.hostPath,
    type: 'stdio',
    // Pinned to one extension id: no other extension can start the host.
    allowed_origins: [`chrome-extension://${options.extensionId}/`],
  }
}

export interface InstallOptions {
  homeDir: string
  platform: NodeJS.Platform
  browsers: readonly Browser[]
  hostPath: string
  extensionId: string
  /** Directory of the unpacked extension; receives bridge-config.json. */
  extensionDir: string
  /** The credential broker. The value is handed over once and never returned or logged. */
  storeSecret(name: string, value: string): Promise<void>
}

export interface InstallResult {
  secretRef: typeof SECRET_REF
  manifests: string[]
  extensionConfig: string
}

/** Generates a fresh per-install secret, stores it as omnis-bridge and writes the host manifests. */
export async function installBridge(options: InstallOptions): Promise<InstallResult> {
  const manifest = hostManifest({ hostPath: options.hostPath, extensionId: options.extensionId })
  const dirs = options.browsers.map((b) => hostManifestDir(b, options.platform, options.homeDir))
  const secret = randomBytes(32).toString('hex')
  await options.storeSecret('omnis-bridge', secret)
  const manifests: string[] = []
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${HOST_NAME}.json`)
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 })
    manifests.push(file)
  }
  await mkdir(options.extensionDir, { recursive: true })
  const extensionConfig = path.join(options.extensionDir, 'bridge-config.json')
  await writeFile(extensionConfig, `${JSON.stringify({ secret })}\n`, { mode: 0o600 })
  return { secretRef: SECRET_REF, manifests, extensionConfig }
}
