import { runStdioToolServer } from '@omnis/shared'
import { echoTool } from './echo.js'
import { fsDeleteTool } from './fs-delete.js'
import { fsReadTool } from './fs-read.js'

// Phase-0 stubs as one MCP server. Roots for fs-read come from the stub's own defaults.
runStdioToolServer({ serverName: 'omnis-stub', tools: [echoTool, fsReadTool, fsDeleteTool] })
