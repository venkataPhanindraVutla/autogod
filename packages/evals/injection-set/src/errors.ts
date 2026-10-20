import type { ErrorCode } from './deps.js'

/** Fixed explanation so an injection body cannot leak through a thrown error. */
export class EvalError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'EvalError'
    this.code = code
  }
}
