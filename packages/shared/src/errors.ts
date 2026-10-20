/**
 * Typed errors for library code. Empty catches are not used; callers
 * branch on `code` instead of parsing message text.
 */
export class OmnisError extends Error {
  readonly code: string

  constructor(code: string, explanation: string) {
    super(explanation)
    this.name = 'OmnisError'
    this.code = code
  }
}

/** The tool definition is missing a field the contract helper requires. */
export class ContractError extends OmnisError {
  constructor(explanation: string) {
    super('E_CONTRACT', explanation)
    this.name = 'ContractError'
  }
}
