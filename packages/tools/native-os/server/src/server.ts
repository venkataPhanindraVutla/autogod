import { runStdioToolServer } from '@omnis/shared'
import { createNativeOsRegistry } from './registry.js'

// The groups read OMNIS_NATIVE_HELPER on each call, so the launcher's requiredEnv
// check is what keeps this server from starting without a helper.
runStdioToolServer({ serverName: 'omnis-native-os', tools: createNativeOsRegistry().tools })
