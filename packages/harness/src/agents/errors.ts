/**
 * Agent failures use the closed error codes. Explanations are static, or they
 * name a capability id: a query, a description, or an argument can carry a
 * secret, and this message is allowed to reach a log.
 */
import type { ErrorCode } from '@omnis/capability-spec'
import { type AgentTrace, emptyTrace } from './trace.js'

export class AgentError extends Error {
  readonly code: ErrorCode
  readonly trace: AgentTrace

  constructor(code: ErrorCode, explanation: string, trace: AgentTrace = emptyTrace()) {
    super(explanation)
    this.name = 'AgentError'
    this.code = code
    this.trace = trace
  }
}
