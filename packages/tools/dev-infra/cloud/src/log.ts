import { createLogger } from '@omnis/shared'

const listeners = new Set<(line: string) => void>()

/** The sink redacts. Fields are codes and tiers, never argv, env, or response bodies. */
export const logger = createLogger((line) => {
  for (const listener of listeners) listener(line)
})

export function tapLogs(listener: (line: string) => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function logOutcome(
  event: string,
  fields: { dry_run: boolean; ok: boolean; code?: string; tier: number },
): void {
  logger.info(event, fields)
}
