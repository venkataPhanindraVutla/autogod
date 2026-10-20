import type { ErrorCode } from '@omnis/capability-spec'

/**
 * Retriever failures use the closed error codes from capability-spec.
 * Explanations stay static or name a capability id: a description or a
 * query can carry a secret, and this message is allowed to reach a log.
 */
export class RetrieverError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'RetrieverError'
    this.code = code
  }
}
