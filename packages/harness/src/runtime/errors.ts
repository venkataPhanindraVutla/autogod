import { RpcFailure } from '../ipc/index.js'

/** Fixed messages only. A request value must never be copied into one. */
export function unknownTask(): RpcFailure {
  return new RpcFailure('E_UNSUPPORTED', 'unknown task')
}

export function wrongState(): RpcFailure {
  return new RpcFailure('E_UNSUPPORTED', 'the task is not in a state that accepts this call')
}

export function denied(message: string): RpcFailure {
  return new RpcFailure('E_DENIED', message)
}
