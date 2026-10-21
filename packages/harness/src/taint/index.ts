export { TaintError } from './errors.js'
export {
  ConfirmationSchema,
  ProvenanceSchema,
  TagInputSchema,
  UntrustedSourceSchema,
} from './schema.js'
export type { Provenance, Tagged, TaintConfirmation, UntrustedSource } from './schema.js'
export { createTaintTracker } from './tracker.js'
export { MIN_FRAGMENT } from './fingerprint.js'
export type { TaintDecision, TaintSnapshot, TaintSource, TaintTracker, TaintTrackerOptions } from './tracker.js'
