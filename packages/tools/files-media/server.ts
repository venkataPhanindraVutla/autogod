/**
 * One MCP server for the whole files-media domain (search, crud, archive,
 * convert, storage, media). They share granted roots and the same failure modes
 * (missing bsdtar, ffmpeg, ripgrep), so one process is simpler to supervise
 * than five. Aggregation stays inside this server folder.
 */
import { grantedRootsFromEnv, runStdioToolServer } from '../../shared/src/index.js'
import { createArchiveTool } from './archive/src/index.js'
import { createConvertAvTool, createConvertDocTool, createConvertImageTool } from './convert/src/index.js'
import { createMediaTools } from './media/src/index.js'
import { crudTools } from './crud/src/index.js'
import { filesSearch } from './search/index.js'
import { storageTools } from './storage/src/index.js'

const roots = grantedRootsFromEnv()

runStdioToolServer({
  serverName: 'omnis-files-media',
  tools: [
    filesSearch,
    ...crudTools,
    createArchiveTool({ roots }),
    createConvertDocTool({ roots }),
    createConvertImageTool({ roots }),
    createConvertAvTool({ roots }),
    ...storageTools,
    ...createMediaTools({ roots }),
  ],
})
