import { randomBytes } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { HelperCall } from '../../../../shared/src/platform/index.js'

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
  // Windows registers hosts in the registry, not in a directory (see `installBridge`).
  throw new InstallError('E_UNSUPPORTED: Windows registers native hosts in the registry, not in a directory')
}

/** HKCU keys (relative to the hive) the helper's `registry.set_user_key` accepts, and no others. */
export const WINDOWS_HOST_KEYS: Readonly<Record<'chrome' | 'edge', string>> = {
  chrome: `Software\\Google\\Chrome\\NativeMessagingHosts\\${HOST_NAME}`,
  edge: `Software\\Microsoft\\Edge\\NativeMessagingHosts\\${HOST_NAME}`,
}

/** The manifest file name the helper insists on. */
const WINDOWS_MANIFEST_FILE = `${HOST_NAME}.json`
const WINDOWS_LAUNCHER_FILE = `${HOST_NAME}.cmd`
/** A path or argument that is put inside a .cmd line must not be able to end the quoting or expand. */
const CMD_UNSAFE = /["%\r\n\0^&|<>!]/

function cmdQuote(value: string): string {
  if (CMD_UNSAFE.test(value)) throw new InstallError(`"${value.replace(/[^\x20-\x7e]/g, '?')}" cannot be put in a .cmd launcher`)
  return `"${value}"`
}

/** The `.cmd` Chrome starts: it names the config file (not the secret) and runs the host entry. */
export function windowsLauncher(options: { node: string; hostArgs: readonly string[]; configPath: string }): string {
  const args = options.hostArgs.map(cmdQuote).join(' ')
  return [
    '@echo off',
    `set ${cmdQuote(`OMNIS_BRIDGE_CONFIG=${options.configPath}`)}`,
    `${cmdQuote(options.node)} ${args} %*`,
    '',
  ].join('\r\n')
}

export interface WindowsInstall {
  /** The Omnis data directory (`%LOCALAPPDATA%\\Omnis`); the manifest and the launcher go in `browser-bridge` under it. */
  dataDir: string
  /** The node executable the launcher runs. */
  node: string
  /** Arguments that start `host-main` (flags, loader, script path). */
  hostArgs: readonly string[]
  /** File access, injectable so tests need no Windows paths on disk. Default: node:fs. */
  fs?: { mkdir(dir: string): Promise<void>; writeFile(file: string, text: string, mode?: number): Promise<void> }
  /** Sets the key's default value through the helper's `registry.set_user_key`. */
  setRegistryKey(key: string, value: string): Promise<void>
}

/** `registry.set_user_key` through a helper call. A failure carries the helper's reason, never the value. */
export function registrySetter(call: HelperCall): WindowsInstall['setRegistryKey'] {
  return async (key, value) => {
    const result = await call('registry.set_user_key', { key, value }, undefined)
    if (!result.ok) throw new InstallError(`${result.failure.code}: the browser host could not be registered (${result.failure.explanation})`)
  }
}

export function hostManifest(options: { hostPath: string; extensionId: string; windows?: boolean }): Record<string, unknown> {
  if (!EXTENSION_ID.test(options.extensionId)) throw new InstallError('the extension id must be 32 letters a to p')
  if (!(options.windows ? path.win32.isAbsolute(options.hostPath) : path.isAbsolute(options.hostPath))) throw new InstallError('the host path must be absolute')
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
  /** Required on win32: where and how the host is registered. */
  windows?: WindowsInstall
  /** The credential broker. The value is handed over once and never returned or logged. */
  storeSecret(name: string, value: string): Promise<void>
}

export interface InstallResult {
  secretRef: typeof SECRET_REF
  manifests: string[]
  extensionConfig: string
  /** Windows only: the HKCU keys that now point at the manifest, and the `.cmd` the manifest names. */
  registryKeys?: string[]
  launcher?: string
}

/** Generates a fresh per-install secret, stores it as omnis-bridge and writes the host manifests. */
export async function installBridge(options: InstallOptions): Promise<InstallResult> {
  if (options.platform === 'win32') return installBridgeWindows(options)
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

async function installBridgeWindows(options: InstallOptions): Promise<InstallResult> {
  const win = options.windows
  if (!win) throw new InstallError('E_UNSUPPORTED: the Windows install needs the data directory, node and the helper registry call')
  const unsupported = options.browsers.filter((b) => b !== 'chrome' && b !== 'edge')
  if (unsupported.length > 0) throw new InstallError(`E_UNSUPPORTED: native host registration for ${unsupported.join(', ')} is not implemented on Windows`)
  const w = path.win32
  const fs = win.fs ?? {
    mkdir: async (dir: string) => void (await mkdir(dir, { recursive: true })),
    writeFile: (file: string, text: string, mode?: number) => writeFile(file, text, mode === undefined ? {} : { mode }),
  }
  if (!w.isAbsolute(win.dataDir) || !/^[A-Za-z]:\\/.test(win.dataDir)) throw new InstallError('the data directory must be an absolute drive path')
  const hostDir = w.join(win.dataDir, 'browser-bridge')
  const launcher = w.join(hostDir, WINDOWS_LAUNCHER_FILE)
  const manifestFile = w.join(hostDir, WINDOWS_MANIFEST_FILE)
  const configPath = w.join(options.extensionDir, 'bridge-config.json')
  // Validate everything that is written before the secret is generated or stored.
  const manifest = hostManifest({ hostPath: launcher, extensionId: options.extensionId, windows: true })
  const launcherText = windowsLauncher({ node: win.node, hostArgs: win.hostArgs, configPath })
  const secret = randomBytes(32).toString('hex')
  await options.storeSecret('omnis-bridge', secret)
  await fs.mkdir(hostDir)
  await fs.writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)
  await fs.writeFile(launcher, launcherText)
  await fs.mkdir(options.extensionDir)
  await fs.writeFile(configPath, `${JSON.stringify({ secret })}\n`, 0o600)
  const keys: string[] = []
  for (const browser of options.browsers) {
    const key = WINDOWS_HOST_KEYS[browser as 'chrome' | 'edge']
    await win.setRegistryKey(key, manifestFile)
    keys.push(key)
  }
  return { secretRef: SECRET_REF, manifests: [manifestFile], extensionConfig: configPath, registryKeys: keys, launcher }
}
