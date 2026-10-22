import { OmnisError } from '../../../../shared/src/index.js'
import type { HelperClient } from './helper-client.js'

export const SCREEN_RECORDING_DENIED =
  'Screen Recording permission is not granted: allow it for Omnis in System Settings > Privacy & Security > Screen Recording'

/**
 * Probes Screen Recording through the helper before anything is captured. The probe reads the
 * state and never prompts. Throws E_DENIED naming the permission, or E_UNSUPPORTED when the
 * helper cannot answer; it never assumes the grant.
 */
export async function requireScreenRecording(helper: HelperClient, signal: AbortSignal | undefined): Promise<void> {
  const reply = await helper.call('permissions.probe', {}, { dryRun: false, signal })
  if (!reply.ok) {
    throw new OmnisError('E_UNSUPPORTED', 'the Screen Recording permission could not be read from the macOS helper')
  }
  const state = (reply.after as { screen_recording?: unknown } | null)?.screen_recording
  if (state !== 'granted') throw new OmnisError('E_DENIED', SCREEN_RECORDING_DENIED)
}
