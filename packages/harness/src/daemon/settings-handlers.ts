import type { IpcHandlers } from '../ipc/index.js'
import { RpcFailure } from '../ipc/index.js'

/**
 * The key goes straight to the store. It is not logged, not echoed in the result,
 * and a failure is reported with fixed text because the store's error may carry it.
 */
export function createSettingsHandlers(settings: { setApiKey(key: string): Promise<void> }): IpcHandlers {
  return {
    'settings.set_api_key': async (params) => {
      try {
        await settings.setApiKey(params.key)
      } catch {
        throw new RpcFailure('E_UNSUPPORTED', 'the API key could not be stored')
      }
      return { stored: true as const }
    },
  }
}
