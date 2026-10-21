import type { ChromeApi } from './chrome-types.js'
import { createHandler } from './handler.js'
import { connectBridge } from './native.js'

declare const chrome: ChromeApi

/**
 * The shared secret is written next to the extension by the installer
 * (bridge-config.json, user-only permissions). Reading the extension's own
 * file needs no extra permission, unlike chrome.storage.
 */
async function loadSecret(): Promise<string | null> {
  try {
    const response = await fetch(chrome.runtime.getURL('bridge-config.json'))
    const body = (await response.json()) as { secret?: unknown }
    return typeof body.secret === 'string' && body.secret.length >= 32 ? body.secret : null
  } catch {
    return null
  }
}

const handler = createHandler(chrome)
let delay = 1000

async function connect(): Promise<void> {
  const secret = await loadSecret()
  if (!secret) {
    setTimeout(() => void connect(), 30_000)
    return
  }
  connectBridge(chrome, secret, handler, () => {
    // Host missing or exited: retry with backoff, no fallback of any kind.
    setTimeout(() => void connect(), delay)
    delay = Math.min(delay * 2, 60_000)
  })
}

void connect()
