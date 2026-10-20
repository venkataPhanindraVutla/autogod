import type { ErrorCode } from '@omnis/capability-spec'

/**
 * Fixed explanation. Tool arguments, file bodies, and model text are not
 * copied in: those values can be secrets, and this error is the one a log
 * is allowed to print.
 */
export class DemoError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'DemoError'
    this.code = code
  }
}
