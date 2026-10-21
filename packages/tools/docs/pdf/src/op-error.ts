import type { ErrorCode } from '@omnis/capability-spec'

export class OpError extends Error {
  readonly toolCode: ErrorCode

  constructor(toolCode: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'OpError'
    this.toolCode = toolCode
  }
}
