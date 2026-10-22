/**
 * The host commands the first-run flow and the permission cards use (T-501). They are the shell's own
 * Rust commands, not daemon methods, so they sit beside `IpcBridge` rather than in it. There is no
 * "request a permission" command on purpose: the probe only reads, and the helper that needs a grant
 * is the one that triggers the OS prompt when its feature first runs.
 */
export type PermissionName = 'accessibility' | 'screen_recording' | 'microphone' | 'automation'
export type PermissionState = 'granted' | 'denied' | 'restricted' | 'not_determined'
export type PermissionsStatus = Record<PermissionName, PermissionState>

export const PERMISSION_NAMES: readonly PermissionName[] = ['accessibility', 'screen_recording', 'microphone', 'automation']

/** The persisted keys the webview may read and change. */
export interface HostSettings {
  roots: string[]
  onboarded: boolean
  onboarding_step: number
  mic_explained: boolean
}

export type SettingsPatch = Partial<HostSettings>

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
