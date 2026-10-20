import type { ErrorCode } from '@omnis/capability-spec'
import { OmnisError } from '@omnis/shared'

/**
 * Closed set from the capability contract. A missing name is a refusal
 * (E_DENIED). A store that cannot answer is E_UNSUPPORTED. An aborted
 * read is E_TIMEOUT. There is no separate "missing credential" code.
 */
export type CredentialErrorCode = Extract<ErrorCode, 'E_DENIED' | 'E_TIMEOUT' | 'E_UNSUPPORTED'>

export class CredentialError extends OmnisError {
  readonly code: CredentialErrorCode

  constructor(code: CredentialErrorCode, explanation: string) {
    super(code, explanation)
    this.name = 'CredentialError'
    this.code = code
  }
}

/** Store and keychain failures may put a secret in `Error.message`. Callers must not forward it. */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
