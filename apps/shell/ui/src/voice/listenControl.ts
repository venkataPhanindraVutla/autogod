import type { createHelperLink } from './helperLink'
import type { HelperMessage } from './types'

/** First use of a locale loads the speech model, so starting may take a few seconds. */
export const LISTEN_START_TIMEOUT_MS = 20_000
/** After `listen.stop` the text comes back in well under a second; this only catches a helper that never answers. */
export const FINAL_TIMEOUT_MS = 20_000

export const NO_TEXT = 'No text came back from the voice engine. Try again, or type the request.'

const PLAIN: Record<string, string> = {
  audio_unavailable: 'The microphone could not start. Check that Terminal has Microphone access in System Settings, Privacy & Security, then restart Omnis.',
  no_input_device: 'No microphone was found.',
  stt_assets_missing: 'Speech recognition for your language is not installed yet.',
  stt_unavailable: 'Speech recognition could not start.',
  sidecar_unavailable: 'The selected speech engine is not running. Choose Apple speech in Settings.',
  not_listening: 'The voice engine had already stopped listening.',
  listen_cancelled: 'Listening was stopped before it started. Hold the button a little longer.',
}

/**
 * Sends a listen command and waits for the helper's reply. A refusal (`ok: false`, which carries no `event`) used
 * to go unseen, leaving the orb on "Thinking" forever; it now becomes an Error with a plain message.
 */
export async function listenCommand(link: ReturnType<typeof createHelperLink>, command: Record<string, unknown>): Promise<HelperMessage> {
  const reply = await link.request(command, { timeoutMs: LISTEN_START_TIMEOUT_MS })
  if (reply.ok === false) {
    const code = typeof reply.code === 'string' ? reply.code : ''
    throw new Error(PLAIN[code] ?? (typeof reply.message === 'string' && reply.message ? reply.message : 'The voice engine refused the request.'))
  }
  return reply
}
