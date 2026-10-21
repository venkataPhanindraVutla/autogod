import type { ErrorCode } from '@omnis/capability-spec'
import { OmnisError } from '@omnis/shared'

/**
 * Closed set from the capability contract. Messages written here are
 * fixed text: provider response bodies and token values are never copied
 * in, because either may carry a secret.
 */
export class GatewayError extends OmnisError {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(code, explanation)
    this.name = 'GatewayError'
    this.code = code
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
}
