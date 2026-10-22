import type { PlatformOs } from '@omnis/shared/platform'
import type { Provider } from './links.js'

/**
 * Per-app control labels. Meeting apps title a toggle with the action it will
 * perform, so "Mute" means the mic is currently ON. Labels are matched
 * case-insensitively and exactly; a title that matches neither side is
 * "unreadable", never guessed.
 */
export interface ToggleLabels {
  /** Titles shown while the device is on. */
  whenOn: readonly string[]
  /** Titles shown while the device is off. */
  whenOff: readonly string[]
  /** Documented hotkey tried before the AX press, or null. */
  hotkey: string | null
}

export interface AppProfile {
  /** AX app id the port resolves. For Meet this names the agent-browser-owned tab. */
  app: string
  mic: ToggleLabels
  camera: ToggleLabels
  /** Present only while this app is sharing. */
  sharingIndicator: readonly string[]
  stopShareButtons: readonly string[]
  shareButton: readonly string[]
  /** Picker confirm button. */
  shareConfirm: readonly string[]
  /** Screen entries in the share picker. */
  screenEntries: readonly string[]
  /** Present only while in a call. */
  leaveButtons: readonly string[]
  /** Second step some apps show after the first leave press. */
  leaveConfirm: readonly string[]
  joinButtons: readonly string[]
  nameField: boolean
}

export const APPS: Record<Provider, AppProfile> = {
  zoom: {
    app: 'us.zoom.xos',
    mic: { whenOn: ['mute'], whenOff: ['unmute'], hotkey: 'cmd+shift+a' },
    camera: { whenOn: ['stop video'], whenOff: ['start video'], hotkey: 'cmd+shift+v' },
    sharingIndicator: ['you are screen sharing', 'stop share'],
    stopShareButtons: ['stop share'],
    shareButton: ['share screen', 'share'],
    shareConfirm: ['share'],
    screenEntries: ['screen', 'desktop 1'],
    leaveButtons: ['leave', 'end'],
    leaveConfirm: ['leave meeting', 'end meeting for all'],
    joinButtons: ['join'],
    nameField: true,
  },
  teams: {
    app: 'com.microsoft.teams2',
    mic: { whenOn: ['mute', 'mute mic'], whenOff: ['unmute', 'unmute mic'], hotkey: 'cmd+shift+m' },
    camera: { whenOn: ['turn camera off', 'camera off'], whenOff: ['turn camera on', 'camera on'], hotkey: 'cmd+shift+o' },
    sharingIndicator: ['you are sharing', 'stop sharing'],
    stopShareButtons: ['stop sharing'],
    shareButton: ['share', 'share content'],
    shareConfirm: ['share', 'start sharing'],
    screenEntries: ['screen', 'screen 1'],
    leaveButtons: ['leave', 'hang up'],
    leaveConfirm: [],
    joinButtons: ['join now'],
    nameField: true,
  },
  meet: {
    app: 'agent-browser:meet',
    mic: { whenOn: ['turn off microphone'], whenOff: ['turn on microphone'], hotkey: 'cmd+d' },
    camera: { whenOn: ['turn off camera'], whenOff: ['turn on camera'], hotkey: 'cmd+e' },
    sharingIndicator: ['you are presenting', 'stop presenting'],
    stopShareButtons: ['stop presenting'],
    shareButton: ['present now'],
    shareConfirm: ['share'],
    screenEntries: ['your entire screen', 'entire screen'],
    leaveButtons: ['leave call'],
    leaveConfirm: [],
    joinButtons: ['join now', 'ask to join'],
    nameField: true,
  },
}

/** Credential-bearing window titles are never shared (requirement 4). */
export const CREDENTIAL_TITLE =
  /\b(pass(word|code|phrase)s?|secrets?|tokens?|api[ _-]?keys?|credentials?|private[ _-]?keys?|keychain|1password|bitwarden|lastpass|dashlane|otp|2fa|recovery codes?|seed phrase)\b/i

/**
 * Windows entries: the process image names the AX port resolves, and the documented Windows
 * hotkeys (Zoom uses Alt, Teams and Meet use Ctrl). Labels are the same across platforms. The GUI
 * ports themselves stay unavailable on Windows until a port is composed (T-401 adapters).
 */
const WINDOWS_APPS: Record<Provider, { app: string; mic: string; camera: string }> = {
  zoom: { app: 'Zoom.exe', mic: 'alt+a', camera: 'alt+v' },
  teams: { app: 'ms-teams.exe', mic: 'ctrl+shift+m', camera: 'ctrl+shift+o' },
  meet: { app: 'agent-browser:meet', mic: 'ctrl+d', camera: 'ctrl+e' },
}

/** The app and hotkey table for an OS. macOS and Linux share the macOS table (Linux has no GUI ports). */
export function appsFor(os: PlatformOs): Record<Provider, AppProfile> {
  if (os !== 'win32') return APPS
  const entries = (Object.keys(APPS) as Provider[]).map((provider) => {
    const base = APPS[provider]
    const win = WINDOWS_APPS[provider]
    return [
      provider,
      { ...base, app: win.app, mic: { ...base.mic, hotkey: win.mic }, camera: { ...base.camera, hotkey: win.camera } },
    ] as const
  })
  return Object.fromEntries(entries) as Record<Provider, AppProfile>
}
