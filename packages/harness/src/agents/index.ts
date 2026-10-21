export { AgentError } from './errors.js'
export { createManager } from './manager.js'
export type { FocusResult, HandoffData, Manager, ManagerResult } from './manager.js'
export { catalogForSpecialist } from './scope.js'
export type { SpecialistCapabilityTool, SpecialistCoreTool, SpecialistTool, SpecialistView } from './scope.js'
export { createSpecialist } from './specialist.js'
export type { Specialist, SpecialistPlan } from './specialist.js'
export {
  SPECIALIST_DOMAINS,
  SPECIALIST_IDS,
  SPECIALIST_INSTRUCTIONS,
  SpecialistIdSchema,
  capabilityDomain,
  specialistOwns,
} from './specialists.js'
export type { SpecialistId } from './specialists.js'
export { AgentTraceSchema, emptyTrace } from './trace.js'
export type { AgentTrace, FocusedCall, Handoff } from './trace.js'
