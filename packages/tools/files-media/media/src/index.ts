import type { ToolDefinition } from '../../../../shared/src/index.js'
import { createRemoveBackgroundTool } from './bg-remove.js'
import { createCaptureTool } from './capture.js'
import type { CommandExecutor } from './executor.js'
import { createHelperClientFromEnv } from './helper-client.js'
import type { HelperClient } from './helper-client.js'
import { createImageEditTool } from './image-edit.js'
import type { ImageEngine } from './sharp-engine.js'
import { createPlayerControlTool, createPlayerStateTool } from './player.js'
import { createRecordTool } from './record.js'
import type { RecorderAdapter } from './record.js'

export { createPlayerControlTool, createPlayerStateTool } from './player.js'
export { createImageEditTool } from './image-edit.js'
export { createRemoveBackgroundTool } from './bg-remove.js'
export { createCaptureTool } from './capture.js'
export { createRecordTool } from './record.js'
export { createProcessHelperClient, createHelperClientFromEnv } from './helper-client.js'
export { undoJournal as undoMedia } from '../../convert/src/journal.js'

/** All six media capabilities, sharing one set of granted roots and one helper client. */
export function createMediaTools(options: {
  roots: readonly string[]
  helper?: HelperClient
  executor?: CommandExecutor
  engine?: ImageEngine
  recorder?: RecorderAdapter
}): ToolDefinition[] {
  const helper = options.helper ?? createHelperClientFromEnv()
  const shared = { roots: options.roots, ...(options.executor ? { executor: options.executor } : {}) }
  return [
    createPlayerStateTool({ ...shared, helper }),
    createPlayerControlTool({ ...shared, helper }),
    createImageEditTool({ roots: options.roots, ...(options.engine ? { engine: options.engine } : {}) }),
    createRemoveBackgroundTool({ helper, roots: options.roots }),
    createCaptureTool({ ...shared, helper }),
    createRecordTool({ helper, roots: options.roots, ...(options.recorder ? { recorder: options.recorder } : {}) }),
  ]
}
