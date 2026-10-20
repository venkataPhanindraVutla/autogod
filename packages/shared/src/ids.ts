import { randomUUID } from 'node:crypto'
import { OmnisError } from './errors.js'

const PREFIX = /^[a-z][a-z0-9_-]{0,32}$/

/** Prefixed random id. The prefix is constrained so ids stay log-safe. */
export function createId(prefix: string): string {
  if (!PREFIX.test(prefix)) {
    throw new OmnisError('E_UNSUPPORTED', `id prefix "${prefix}" is not a short lowercase token`)
  }
  return `${prefix}_${randomUUID()}`
}
