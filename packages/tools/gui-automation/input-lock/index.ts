export { DEFAULT_INPUT_LOCK_PATH, createHelperInputSource, createInputLock, systemClock, unsafeLockDirReason } from './lock.js'
export type {
  AcquireResult,
  Clock,
  InputLock,
  InputLockLease,
  InputLockOptions,
  LeaseState,
  PhysicalInputSource,
  YieldReason,
} from './lock.js'
