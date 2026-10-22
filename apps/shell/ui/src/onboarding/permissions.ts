import type { TaskEvent } from '../ipc/bridge'
import type { OnboardingHost, PermissionName, PermissionsStatus } from './hostApi'
import { createStore, type Store } from './store'
import { systemNames, type SystemNames } from '../lib/systemNames'

/**
 * Which macOS permission a capability needs, keyed by capability id prefix (the longest prefix wins).
 * Used only to explain an `E_DENIED`; it never grants or requests anything. It applies only on
 * macOS: where the probe reports `not_applicable` for a permission, no card opens for it.
 */
export const PERMISSION_FOR_CAPABILITY: Readonly<Record<string, PermissionName>> = {
  'gui.': 'accessibility',
  'gui.vision.screenshot': 'screen_recording',
  'media.capture.': 'screen_recording',
  'media.recording.': 'screen_recording',
  'media.screen.': 'screen_recording',
  // Scripted app control goes through Apple events.
  'media.player.': 'automation',
  'util.calendar.': 'automation',
  // Window and Space moves drive other apps' windows.
  'native.window.': 'accessibility',
  'native.space.': 'accessibility',
}

/** Capability prefixes that need none of the four grants. A new id must land here or in the table above. */
export const NEEDS_NO_PERMISSION: readonly string[] = [
  'native.audio.',
  'native.display.',
  'native.net.',
  'native.input.',
  'native.storage.',
  'native.power.',
  'native.diag.',
  'native.app.',
  'util.timer.',
  'util.clipboard.',
  'util.notify.',
  'media.image.',
  'vision.',
]

function longestPrefix(capabilityId: string, prefixes: Iterable<string>): string | null {
  let best: string | null = null
  for (const prefix of prefixes) {
    if (capabilityId.startsWith(prefix) && (best === null || prefix.length > best.length)) best = prefix
  }
  return best
}

export function permissionForCapability(capabilityId: string): PermissionName | null {
  const prefix = longestPrefix(capabilityId, Object.keys(PERMISSION_FOR_CAPABILITY))
  return prefix === null ? null : (PERMISSION_FOR_CAPABILITY[prefix] ?? null)
}

export function needsNoPermission(capabilityId: string): boolean {
  return longestPrefix(capabilityId, NEEDS_NO_PERMISSION) !== null
}

export const PERMISSION_INFO: Readonly<Record<PermissionName, { label: string; why: string }>> = {
  accessibility: { label: 'Accessibility', why: 'Omnis uses it to read and press buttons in other apps and to move their windows.' },
  screen_recording: { label: 'Screen Recording', why: 'Omnis uses it to take screenshots and recordings, and to see what is on screen.' },
  microphone: { label: 'Microphone', why: 'Omnis uses it to hear you while you hold the push-to-talk key.' },
  automation: { label: 'Automation', why: 'Omnis uses it to ask apps such as Calendar or Music to do things for you.' },
}

export function stateLabels(names: SystemNames = systemNames()): Readonly<Record<string, string>> {
  return {
    granted: 'Allowed',
    denied: 'Not allowed',
    restricted: `Restricted by ${names.yourDevice}`,
    not_determined: 'Not asked yet',
    not_applicable: 'Not needed on this system',
  }
}

/** What the card says about where the user tried the feature. */
export interface PermissionCardState {
  permission: PermissionName
  /** The capability or feature that was blocked, shown so the reason sits next to what the user tried. */
  feature: string
}

export interface PermissionsState {
  status: PermissionsStatus | null
  /** Set when the probe could not run, so the UI says so instead of showing stale grants. */
  statusError: string | null
  card: PermissionCardState | null
  /** The one-time microphone explainer is showing. */
  micExplainer: boolean
  micExplained: boolean
  /** An action failed in a way the user should see (for example System Settings did not open). */
  error: string | null
}

export interface MicGate {
  /**
   * Returns true when the push-to-talk event must not reach the voice client. A press is held back
   * until the explainer was acknowledged, and while the microphone is known to be denied. The release
   * of a held-back press is held back too.
   */
  intercept(phase: 'press' | 'release'): boolean
}

export interface PermissionsController {
  store: Store<PermissionsState>
  micGate: MicGate
  /** Loads the persisted explainer flag. Does not probe. */
  start(): Promise<void>
  /** One read of the four grants. Never prompts. */
  refresh(): Promise<void>
  /** Feeds daemon task events; an `E_DENIED` on a mapped capability opens the card. */
  handleTaskEvent(event: TaskEvent): void
  acknowledgeMic(): Promise<void>
  openSettings(name: PermissionName): Promise<void>
  /** The card's "Check again": one probe, closes the card if the grant is there now. No loop. */
  checkAgain(): Promise<void>
  dismissCard(): void
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'that did not work'
}

export function createPermissionsController(host: OnboardingHost): PermissionsController {
  const store = createStore<PermissionsState>({ status: null, statusError: null, card: null, micExplainer: false, micExplained: false, error: null })
  /** node ids of each task's plan, so a `task.failed` that names only a node still maps to a capability. */
  const planned = new Map<string, Map<string, string>>()
  let heldPress = false

  async function refresh(): Promise<void> {
    try {
      store.set({ status: await host.permissionsStatus(), statusError: null })
    } catch (error) {
      store.set({ status: null, statusError: message(error) })
    }
  }

  function showCard(capabilityId: string): void {
    const permission = permissionForCapability(capabilityId)
    // Not needed on this system: the denial came from somewhere else, and there is nothing to grant.
    if (permission && store.get().status?.[permission] === 'not_applicable') return
    if (permission) store.set({ card: { permission, feature: capabilityId } })
  }

  const micGate: MicGate = {
    intercept(phase) {
      const state = store.get()
      if (phase === 'release') {
        const held = heldPress
        heldPress = false
        return held
      }
      if (!state.micExplained) {
        heldPress = true
        store.set({ micExplainer: true })
        return true
      }
      const mic = state.status?.microphone
      if (mic === 'denied' || mic === 'restricted') {
        heldPress = true
        store.set({ card: { permission: 'microphone', feature: 'voice' } })
        return true
      }
      heldPress = false
      return false
    },
  }

  return {
    store,
    micGate,
    async start() {
      try {
        const settings = await host.getSettings()
        store.set({ micExplained: settings.mic_explained })
      } catch (error) {
        store.set({ error: message(error) })
      }
    },
    refresh,
    handleTaskEvent(event) {
      switch (event.type) {
        case 'task.plan': {
          const nodes = new Map(event.payload.nodes.map((n) => [n.node_id, n.capability_id] as const))
          planned.set(event.payload.task_id, nodes)
          break
        }
        case 'task.node_finished':
          if (event.payload.summary?.error_code === 'E_DENIED') showCard(event.payload.capability_id)
          break
        case 'task.failed': {
          const { error_code, node_id, task_id } = event.payload
          const capability = node_id ? planned.get(task_id)?.get(node_id) : undefined
          if (error_code === 'E_DENIED' && capability) showCard(capability)
          break
        }
        default:
          break
      }
    },
    async acknowledgeMic() {
      try {
        await host.patchSettings({ mic_explained: true })
        store.set({ micExplained: true, micExplainer: false, error: null })
      } catch (error) {
        store.set({ error: message(error) })
      }
    },
    async openSettings(name) {
      try {
        await host.openPrivacyPane(name)
        store.set({ error: null })
      } catch (error) {
        store.set({ error: message(error) })
      }
    },
    async checkAgain() {
      await refresh()
      const { card, status } = store.get()
      if (card && status?.[card.permission] === 'granted') store.set({ card: null })
    },
    dismissCard() {
      store.set({ card: null })
    },
  }
}
