import type { Readable, Writable } from 'node:stream'
import { attachToolServer, type AttachedToolServer } from '@omnis/shared'
import { echoTool } from './echo.js'
import { fsDeleteTool } from './fs-delete.js'
import { fsReadTool } from './fs-read.js'

export function attachEchoServer(input: Readable, output: Writable): AttachedToolServer {
  return attachToolServer({
    tools: [echoTool],
    input,
    output,
    serverName: 'omnis-stub-echo',
  })
}

export function attachFsServer(input: Readable, output: Writable): AttachedToolServer {
  return attachToolServer({
    tools: [fsReadTool, fsDeleteTool],
    input,
    output,
    serverName: 'omnis-stub-fs',
  })
}
