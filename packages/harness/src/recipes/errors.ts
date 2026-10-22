import type { ErrorCode } from '@omnis/capability-spec'

/** Explanations never carry argument values, request text or tainted text. */
export class RecipeError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, explanation: string) {
    super(explanation)
    this.name = 'RecipeError'
    this.code = code
  }
}
