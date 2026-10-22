/**
 * The host commands the first-run flow and the permission cards use (T-501). They are the shell's own
 * Rust commands, not daemon methods, so they sit beside `IpcBridge` rather than in it. There is no
 * "request a permission" command on purpose: the probe only reads, and the helper that needs a grant
 * is the one that triggers the OS prompt when its feature first runs.
 */
export type PermissionName = 'accessibility' | 'screen_recording' | 'microphone' | 'automation'
/** `not_applicable`: the OS has no such grant (Windows, Linux), so nothing is shown and nothing blocks. */
export type PermissionState = 'granted' | 'denied' | 'restricted' | 'not_determined' | 'not_applicable'
export type PermissionsStatus = Record<PermissionName, PermissionState>

export const PERMISSION_NAMES: readonly PermissionName[] = ['accessibility', 'screen_recording', 'microphone', 'automation']

/** The persisted keys the webview may read and change. */
export interface HostSettings {
  roots: string[]
  onboarded: boolean
  onboarding_step: number
  mic_explained: boolean
  /** Read-only here: `notify` or `ask`. The webview cannot change it; the daemon reads it at start. */
  tier2_mode?: string
  /** Voice preferences (T-308, T-504). Null or missing means "not chosen yet". */
  voice_mode?: string | null
  voice_stt_engine?: string | null
  voice_strategy?: string | null
  voice_native_voice?: string | null
  voice_prepared?: Record<string, { ref_voice: string; hash: string }> | null
  voice_migrated?: boolean
}

/** The keys `settings_patch` accepts. The host validates every one of them again. */
export type SettingsPatch = Partial<Omit<HostSettings, 'tier2_mode' | 'voice_mode' | 'voice_stt_engine' | 'voice_strategy' | 'voice_native_voice' | 'voice_prepared'>> & {
  voice_mode?: 'dictate' | 'local' | 'realtime'
  voice_stt_engine?: 'apple' | 'parakeet'
  voice_strategy?: 'designed' | 'instruct' | 'kokoro' | 'native'
  voice_native_voice?: string
  voice_prepared?: Record<string, { ref_voice: string; hash: string }>
}

export interface ShortcutConfig {
  command_bar: string
  push_to_talk: string
  kill_switch: string
}

export interface OnboardingHost {
  /** Reads the four grants through the main helper. Takes no argument: it can only read. */
  permissionsStatus(): Promise<PermissionsStatus>
  /** Opens the fixed System Settings pane for one permission. */
  openPrivacyPane(name: PermissionName): Promise<void>
  getSettings(): Promise<HostSettings>
  patchSettings(patch: SettingsPatch): Promise<HostSettings>
  /** The native folder picker. Resolves to null when the user cancels. */
  pickFolder(): Promise<string | null>
  shortcutConfig(): Promise<ShortcutConfig>
}
