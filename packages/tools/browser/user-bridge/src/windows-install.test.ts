import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HelperCall } from '../../../../shared/src/platform/index.js'
import { HOST_NAME, InstallError, WINDOWS_HOST_KEYS, hostManifestDir, installBridge, registrySetter, windowsLauncher } from './install.js'

const EXT_ID = 'a'.repeat(32)
const DATA = 'C:\\Users\\me\\AppData\\Local\\Omnis'
const EXT_DIR = 'C:\\Users\\me\\AppData\\Local\\Omnis\\extension'

function memoryFs(): { files: Map<string, string>; modes: Map<string, number | undefined>; fs: NonNullable<Parameters<typeof installBridge>[0]['windows']>['fs'] } {
  const files = new Map<string, string>()
  const modes = new Map<string, number | undefined>()
  return {
    files,
    modes,
    fs: {
      mkdir: async () => undefined,
      writeFile: async (file, text, mode) => {
        files.set(file, text)
        modes.set(file, mode)
      },
    },
  }
}

describe('Windows native host registration', () => {
  it('has fixed HKCU keys for Chrome and Edge and no directory form', () => {
    expect(WINDOWS_HOST_KEYS.chrome).toBe('Software\\Google\\Chrome\\NativeMessagingHosts\\com.omnis.bridge')
    expect(WINDOWS_HOST_KEYS.edge).toBe('Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.omnis.bridge')
    expect(() => hostManifestDir('chrome', 'win32', 'C:\\h')).toThrow(/E_UNSUPPORTED.*registry/)
  })

  it('writes the manifest and the .cmd launcher in the data dir and registers both browsers through the helper', async () => {
    const mem = memoryFs()
    const stored: Record<string, string> = {}
    const calls: Array<{ method: string; params: Record<string, string> }> = []
    const call: HelperCall = async (method, params) => {
      calls.push({ method, params })
      return { ok: true, after: { exists: true } }
    }
    const result = await installBridge({
      homeDir: 'C:\\Users\\me',
      platform: 'win32',
      browsers: ['chrome', 'edge'],
      hostPath: 'unused-on-windows',
      extensionId: EXT_ID,
      extensionDir: EXT_DIR,
      windows: {
        dataDir: DATA,
        node: 'C:\\Program Files\\nodejs\\node.exe',
        hostArgs: ['--import', 'C:\\omnis\\config\\ts-register.mjs', 'C:\\omnis\\host-main.ts'],
        fs: mem.fs,
        setRegistryKey: registrySetter(call),
      },
      storeSecret: async (name, value) => void (stored[name] = value),
    })
    const manifestPath = `${DATA}\\browser-bridge\\${HOST_NAME}.json`
    const launcherPath = `${DATA}\\browser-bridge\\${HOST_NAME}.cmd`
    expect(calls).toEqual([
      { method: 'registry.set_user_key', params: { key: WINDOWS_HOST_KEYS.chrome, value: manifestPath } },
      { method: 'registry.set_user_key', params: { key: WINDOWS_HOST_KEYS.edge, value: manifestPath } },
    ])
    expect(result.registryKeys).toEqual([WINDOWS_HOST_KEYS.chrome, WINDOWS_HOST_KEYS.edge])
    expect(result.launcher).toBe(launcherPath)
    expect(JSON.parse(mem.files.get(manifestPath)!)).toEqual({
      name: HOST_NAME,
      description: 'Omnis browser bridge',
      path: launcherPath,
      type: 'stdio',
      allowed_origins: [`chrome-extension://${EXT_ID}/`],
    })
    expect(mem.files.get(launcherPath)).toContain(`set "OMNIS_BRIDGE_CONFIG=${EXT_DIR}\\bridge-config.json"`)
    expect(stored['omnis-bridge']).toMatch(/^[0-9a-f]{64}$/)
    // The secret is only in the owner-only extension config; not in the manifest, the launcher or any helper call.
    const secret = stored['omnis-bridge']!
    expect(JSON.parse(mem.files.get(result.extensionConfig)!)).toEqual({ secret })
    expect(mem.modes.get(result.extensionConfig)).toBe(0o600)
    expect(JSON.stringify(calls)).not.toContain(secret)
    expect(mem.files.get(manifestPath)).not.toContain(secret)
    expect(mem.files.get(launcherPath)).not.toContain(secret)
  })

  it('refuses unsupported input before it stores a secret', async () => {
    const mem = memoryFs()
    const stored: Record<string, string> = {}
    const base = {
      homeDir: 'C:\\Users\\me',
      platform: 'win32' as const,
      hostPath: 'x',
      extensionId: EXT_ID,
      extensionDir: EXT_DIR,
      storeSecret: async (name: string, value: string) => void (stored[name] = value),
    }
    const windows = { dataDir: DATA, node: 'C:\\node.exe', hostArgs: ['C:\\h.ts'], fs: mem.fs, setRegistryKey: async () => undefined }
    await expect(installBridge({ ...base, browsers: ['chrome'] })).rejects.toThrow(/E_UNSUPPORTED/)
    await expect(installBridge({ ...base, browsers: ['brave'], windows })).rejects.toThrow(/E_UNSUPPORTED/)
    await expect(installBridge({ ...base, browsers: ['chrome'], windows: { ...windows, dataDir: '/tmp/x' } })).rejects.toThrow(InstallError)
    await expect(installBridge({ ...base, browsers: ['chrome'], windows: { ...windows, node: 'C:\\no"de.exe' } })).rejects.toThrow(/\.cmd/)
    expect(stored).toEqual({})
    expect(mem.files.size).toBe(0)
  })

  it('a helper refusal (any key outside the two) surfaces as an install error', async () => {
    const call: HelperCall = async () => ({ ok: false, failure: { code: 'E_DENIED', explanation: 'only the Omnis browser bridge host keys can be set' } })
    await expect(registrySetter(call)('Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'C:\\x\\com.omnis.bridge.json')).rejects.toThrow(/E_DENIED/)
  })

  it('the launcher names the config file, never the secret, and passes the browser arguments through', () => {
    const text = windowsLauncher({ node: 'C:\\Program Files\\nodejs\\node.exe', hostArgs: ['C:\\omnis\\host-main.ts'], configPath: 'C:\\ext\\bridge-config.json' })
    expect(text).toBe(
      ['@echo off', 'set "OMNIS_BRIDGE_CONFIG=C:\\ext\\bridge-config.json"', '"C:\\Program Files\\nodejs\\node.exe" "C:\\omnis\\host-main.ts" %*', ''].join('\r\n'),
    )
    expect(() => windowsLauncher({ node: 'C:\\n%PATH%\\node.exe', hostArgs: [], configPath: 'C:\\c.json' })).toThrow(InstallError)
    expect(() => windowsLauncher({ node: 'C:\\n.exe', hostArgs: ['a&calc'], configPath: 'C:\\c.json' })).toThrow(InstallError)
    expect(path.win32.isAbsolute(DATA)).toBe(true)
  })
})
