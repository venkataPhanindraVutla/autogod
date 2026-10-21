import { createLogger } from '@omnis/shared'

const listeners = new Set<(line: string) => void>()

/**
 * The sink redacts, then fans out. Library code never writes to the console.
 * Callers must not pass file bodies, screenshots, or secrets as fields.
 */
export const logger = createLogger((line) => {
  for (const listener of listeners) listener(line)
})

export function tapLogs(listener: (line: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function logOutcome(event: string, fields: { action?: string; dry_run: boolean; ok: boolean; code?: string }): void {
  logger.info(event, fields)
}
