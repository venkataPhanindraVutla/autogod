import type { Readable, Writable } from 'node:stream'
import { attachToolServer } from './server.js'
import type { ToolDefinition } from './types.js'
import { isAbsolutePath } from '../platform/paths.js'

/**
 * Entry point for a tool server process: MCP over this process's stdio.
 * stdout carries protocol frames only, so nothing else may write to it.
 * The server ends when the launcher closes stdin.
 */
export function runStdioToolServer(options: {
  serverName: string
  tools: readonly ToolDefinition[]
  input?: Readable
  output?: Writable
  onClose?: () => void
}): void {
  const input = options.input ?? process.stdin
  const attached = attachToolServer({
    tools: options.tools,
    input,
    output: options.output ?? process.stdout,
    serverName: options.serverName,
  })
  const finish = () => {
    attached.close()
    if (options.onClose) options.onClose()
    else process.exit(0)
  }
  input.once('end', finish)
  input.once('close', finish)
}

/**
 * Granted roots the launcher passed in `OMNIS_GRANTED_ROOTS` (a JSON array of
 * absolute paths from the manifest). Anything malformed yields no roots,
 * which every tool treats as "nothing is granted".
 */
export function grantedRootsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  try {
    const parsed: unknown = JSON.parse(env.OMNIS_GRANTED_ROOTS ?? '[]')
    if (Array.isArray(parsed) && parsed.every((root) => typeof root === 'string' && isAbsolutePath(root))) {
      return parsed as string[]
    }
  } catch {
    // fall through: a bad value grants nothing
  }
  return []
}
