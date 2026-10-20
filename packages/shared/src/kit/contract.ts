import { ContractError } from '../errors.js'
import { TOOL_ERROR_CODES, type ToolResultBody } from './types.js'

const TIERS = [0, 1, 2, 3] as const

export interface ContractFields {
  tier?: unknown
  dry_run?: unknown
  idempotency_key?: unknown
}

/**
 * Fails closed when tier, dry_run or idempotency is absent. A mutation
 * (tier >= 1) must also set dry_run to true: a present `false` would let
 * a change run with no preview.
 */
export function assertCapabilityContract(capability: ContractFields): void {
  if (capability.tier === undefined || capability.tier === null) {
    throw new ContractError('tier is missing')
  }
  if (typeof capability.tier !== 'number' || !TIERS.includes(capability.tier as (typeof TIERS)[number])) {
    throw new ContractError('tier must be 0, 1, 2 or 3')
  }
  if (typeof capability.dry_run !== 'boolean') {
    throw new ContractError('dry_run is missing')
  }
  if (typeof capability.idempotency_key !== 'string' || capability.idempotency_key.length === 0) {
    throw new ContractError('idempotency is missing')
  }
  if (capability.tier >= 1 && capability.dry_run !== true) {
    throw new ContractError('a mutation must support dry_run')
  }
}

export function assertToolResult(value: unknown): ToolResultBody {
  if (typeof value !== 'object' || value === null) {
    throw new ContractError('tool result must be an object')
  }
  const result = value as Partial<ToolResultBody>
  if (typeof result.ok !== 'boolean' || typeof result.dry_run !== 'boolean') {
    throw new ContractError('tool result is missing ok or dry_run')
  }
  if (!('undo_handle' in result)) {
    throw new ContractError('tool result is missing undo_handle')
  }
  const handle = result.undo_handle
  const reason = result.undo_unavailable_reason
  if (handle === null) {
    if (typeof reason !== 'string' || reason.length === 0) {
      throw new ContractError('a null undo_handle requires undo_unavailable_reason')
    }
  } else if (typeof handle !== 'string' || handle.length === 0) {
    throw new ContractError('undo_handle must be a non-empty string or null')
  } else if (reason !== undefined) {
    throw new ContractError('undo_unavailable_reason is only set when undo_handle is null')
  }
  if (result.ok && result.error) {
    throw new ContractError('a successful result does not carry an error')
  }
  if (!result.ok) {
    const code = result.error?.code
    if (!code || !TOOL_ERROR_CODES.includes(code) || !result.error?.explanation) {
      throw new ContractError('a failed result carries an error code and an explanation')
    }
  }
  return result as ToolResultBody
}
