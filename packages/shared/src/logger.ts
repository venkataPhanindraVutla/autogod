import { redact } from './redact.js'

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void
  error(event: string, fields?: Record<string, unknown>): void
}

/**
 * Default sink is a no-op. Library code must not write to the console,
 * and a caller that wants output has to pass a sink that already redacts
 * because every line is passed through `redact` first.
 */
export function createLogger(write: (line: string) => void = () => {}): Logger {
  function emit(level: 'info' | 'error', event: string, fields?: Record<string, unknown>): void {
    const line = JSON.stringify(redact({ level, event, fields: fields ?? {} }))
    write(line)
  }
  return {
    info: (event, fields) => emit('info', event, fields),
    error: (event, fields) => emit('error', event, fields),
  }
}
