import type { HostSettings, OnboardingHost, SettingsPatch, ShortcutConfig } from './hostApi'
import type { PermissionsController } from './permissions'
import { createStore, type Store } from './store'

export const STEPS = ['welcome', 'api_key', 'folders', 'voice', 'permissions'] as const
export type StepName = (typeof STEPS)[number]

export interface FlowState {
  ready: boolean
  /** The setup panel is showing: first run, or reopened from Settings. */
  open: boolean
  step: number
  settings: HostSettings | null
  shortcuts: ShortcutConfig | null
  error: string | null
}

export interface OnboardingFlow {
  store: Store<FlowState>
  start(): Promise<void>
  next(): Promise<void>
  back(): Promise<void>
  /** Closes setup without finishing. The step is kept so Settings can resume it. */
  skip(): Promise<void>
  finish(): Promise<void>
  /** Settings entry: shows setup again at the saved step. */
  reopen(): void
  addFolder(): Promise<void>
  removeFolder(path: string): Promise<void>
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'that did not work'
}

const clampStep = (step: number) => Math.min(STEPS.length - 1, Math.max(0, Math.trunc(step) || 0))

/**
 * First-run setup. `onboarded` and the resume step live in the host's settings, so a reload or a
 * restart picks up where the user left off. Nothing here requests a permission: the last step only
 * shows what the probe reads.
 */
export function createOnboardingFlow(host: OnboardingHost, permissions: Pick<PermissionsController, 'refresh'>): OnboardingFlow {
  const store = createStore<FlowState>({ ready: false, open: false, step: 0, settings: null, shortcuts: null, error: null })

  async function save(patch: SettingsPatch): Promise<boolean> {
    try {
      store.set({ settings: await host.patchSettings(patch), error: null })
      return true
    } catch (error) {
      store.set({ error: message(error) })
      return false
    }
  }

  async function goTo(step: number): Promise<void> {
    const target = clampStep(step)
    if (await save({ onboarding_step: target })) {
      store.set({ step: target })
      if (STEPS[target] === 'permissions') await permissions.refresh()
    }
  }

  const flow: OnboardingFlow = {
    store,
    async start() {
      try {
        const [settings, shortcuts] = await Promise.all([host.getSettings(), host.shortcutConfig()])
        const step = clampStep(settings.onboarding_step)
        store.set({ ready: true, settings, shortcuts, step, open: !settings.onboarded, error: null })
        if (!settings.onboarded && STEPS[step] === 'permissions') await permissions.refresh()
      } catch (error) {
        store.set({ ready: true, error: message(error) })
      }
    },
    async next() {
      if (store.get().step >= STEPS.length - 1) return flow.finish()
      return goTo(store.get().step + 1)
    },
    async back() {
      return goTo(store.get().step - 1)
    },
    async skip() {
      if (await save({ onboarded: true })) store.set({ open: false })
    },
    async finish() {
      if (await save({ onboarded: true, onboarding_step: 0 })) store.set({ open: false, step: 0 })
    },
    reopen() {
      store.set({ open: true })
      if (STEPS[store.get().step] === 'permissions') void permissions.refresh()
    },
    async addFolder() {
      try {
        const picked = await host.pickFolder()
        if (!picked) return
        const roots = store.get().settings?.roots ?? []
        await save({ roots: roots.includes(picked) ? roots : [...roots, picked] })
      } catch (error) {
        store.set({ error: message(error) })
      }
    },
    async removeFolder(path) {
      const roots = store.get().settings?.roots ?? []
      await save({ roots: roots.filter((root) => root !== path) })
    },
  }
  return flow
}
