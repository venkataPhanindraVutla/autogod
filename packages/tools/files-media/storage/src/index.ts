export { blake3Hex } from './blake3.js'
export { cacheCleanup, cacheCleanupCapability } from './cache-cleanup.js'
export { dedupe, dedupeCapability } from './dedupe.js'
export { sizeScan, sizeScanCapability } from './size-scan.js'
import { cacheCleanup } from './cache-cleanup.js'
import { dedupe } from './dedupe.js'
import { sizeScan } from './size-scan.js'

/** Integrator registers this list. This package does not own the files-media registry. */
export const storageTools = [sizeScan, cacheCleanup, dedupe]
