import { invoke } from '@tauri-apps/api/core'
import { BridgeError } from '../ipc/bridge'
import type { HostSettings, OnboardingHost, PermissionsStatus, ShortcutConfig } from './hostApi'

function failure(error: unknown): BridgeError {
  if (typeof error === 'object' && error !== null && 'code' in error && 'message' in error) {
    return new BridgeError(String((error as { code: unknown }).code), String((error as { message: unknown }).message))
  }
  return new BridgeError('E_BRIDGE', typeof error === 'string' ? error : 'the host did not answer')
}

async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return (await invoke(command, args)) as T
  } catch (error) {
    throw failure(error)
  }
}

export function createTauriHost(): OnboardingHost {
  return {
    permissionsStatus: () => call<PermissionsStatus>('permissions_status'),
    openPrivacyPane: (name) => call<void>('open_privacy_pane', { name }),
    getSettings: () => call<HostSettings>('settings_get'),
    patchSettings: (patch) => call<HostSettings>('settings_patch', { patch }),
    pickFolder: () => call<string | null>('pick_folder'),
    shortcutConfig: () => call<ShortcutConfig>('shortcut_config'),
  }
}
