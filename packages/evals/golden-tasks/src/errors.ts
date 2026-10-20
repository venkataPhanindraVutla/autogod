import type { ErrorCode } from './deps.js'

/**
 * Refusals from the loader and the scorer. `explanation` is a fixed string:
 * a fixture body, argument, or secret must not be copied into the message.
 */
export class EvalError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'EvalError'
    this.code = code
  }
}
