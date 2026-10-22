import type { VoiceHostPatch, VoiceHostValues, VoiceSettingsHost } from '../voice/localSettings'

/** The host's voice settings in memory. Every patch is recorded; `failWith` makes saves fail, like a refused patch. */
export function createFakeVoiceHost(initial: VoiceHostValues = {}, options: { failWith?: () => Error | null } = {}) {
  let values: VoiceHostValues = { ...initial }
  const patches: VoiceHostPatch[] = []
  const host: VoiceSettingsHost = {
    async getSettings() {
      return values
    },
    async patchSettings(patch) {
      const error = options.failWith?.()
      if (error) throw error
      patches.push(patch)
      values = { ...values, ...patch }
      return values
    },
  }
  return { host, patches, values: () => values }
}
