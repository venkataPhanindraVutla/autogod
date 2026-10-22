import type { HostSettings, OnboardingHost, PermissionName, PermissionsStatus, SettingsPatch, ShortcutConfig } from './hostApi'

export interface HostCall {
  name: string
  args: unknown[]
}

export const ALL_GRANTED: PermissionsStatus = { accessibility: 'granted', screen_recording: 'granted', microphone: 'granted', automation: 'granted' }

/** A fake Rust host for tests: settings live in memory and every call is recorded. It touches nothing real. */
export function createFakeHost(
  options: {
    settings?: Partial<HostSettings>
    status?: PermissionsStatus
    picks?: Array<string | null>
    probeFails?: boolean
    shortcuts?: ShortcutConfig
  } = {},
) {
  const calls: HostCall[] = []
  let settings: HostSettings = { roots: [], onboarded: false, onboarding_step: 0, mic_explained: false, ...options.settings }
  let status: PermissionsStatus = options.status ?? ALL_GRANTED
  const picks = [...(options.picks ?? [])]
  const shortcuts = options.shortcuts ?? { command_bar: 'CommandOrControl+Shift+Space', push_to_talk: 'Control+Alt+Space', kill_switch: 'Control+Alt+Shift+Backspace' }
  const note = (name: string, ...args: unknown[]) => void calls.push({ name, args })
  const host: OnboardingHost = {
    async permissionsStatus(...args: unknown[]) {
      note('permissionsStatus', ...args)
      if (options.probeFails) throw new Error('the macOS helper is not configured')
      return status
    },
    async openPrivacyPane(name: PermissionName) {
      note('openPrivacyPane', name)
    },
    async getSettings() {
      note('getSettings')
      return settings
    },
    async patchSettings(patch: SettingsPatch) {
      note('patchSettings', patch)
      settings = { ...settings, ...patch }
      return settings
    },
    async pickFolder() {
      note('pickFolder')
      return picks.shift() ?? null
    },
    async shortcutConfig() {
      note('shortcutConfig')
      return shortcuts
    },
  }
  return {
    host,
    calls,
    names: () => calls.map((c) => c.name),
    settings: () => settings,
    setStatus: (next: PermissionsStatus) => void (status = next),
  }
}
