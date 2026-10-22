/** Raised when a call would exceed the configured token cap. Not retried. */
export class BudgetExceededError extends Error {
  readonly code = 'E_BUDGET' as const

  constructor(explanation: string) {
    super(explanation)
    this.name = 'BudgetExceededError'
  }
}

/**
 * E_UNSUPPORTED: the alias is not one of the six config aliases, or the
 * provider response omitted usage. No model name is substituted.
 * E_TIMEOUT: the caller aborted the call.
 * E_DENIED: the model refused the request.
 */
export class GatewayError extends Error {
  readonly code: 'E_UNSUPPORTED' | 'E_TIMEOUT' | 'E_DENIED'

  constructor(code: 'E_UNSUPPORTED' | 'E_TIMEOUT' | 'E_DENIED',explanation: string) {
    super(explanation)
    this.name = 'GatewayError'
    this.code = code
  }
}

/** Transport failures. Only `retriable` ones are tried again. */
export class TransportError extends Error {
  readonly retriable: boolean

  constructor(explanation: string, retriable: boolean) {
    super(explanation)
    this.name = 'TransportError'
    this.retriable = retriable
  }
}
