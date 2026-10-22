/** A failure a method handler returns as a JSON-RPC error. Messages are fixed text; never copy request values into one. */
export const RPC_APP_ERROR = -32000

export type RpcErrorCode = 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' | 'E_PARTIAL'

export class RpcFailure extends Error {
  readonly rpcCode: number
  readonly code: RpcErrorCode

  constructor(code: RpcErrorCode, message: string, rpcCode: number = RPC_APP_ERROR) {
    super(message)
    this.name = 'RpcFailure'
    this.code = code
    this.rpcCode = rpcCode
  }
}
