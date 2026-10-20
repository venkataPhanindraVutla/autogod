import path from 'node:path'
import type { ArgsSchema } from '@omnis/shared'

export function pathArgs(id: string): ArgsSchema {
  return {
    parse(input: unknown): { path: string } {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new Error(`${id} arguments must be an object`)
      }
      const filePath = (input as { path?: unknown }).path
      if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
        throw new Error(`${id} requires a non-empty string path`)
      }
      return { path: filePath }
    },
    toJSONSchema(): Record<string, unknown> {
      return {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
        additionalProperties: false,
      }
    },
  }
}

/**
 * A relative path would be resolved against the server's cwd. The stub
 * refuses that so a call cannot reach a file the caller did not name absolutely.
 */
export function isAbsoluteFilePath(filePath: string): boolean {
  return path.isAbsolute(filePath)
}

export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

export function readOptions(signal: AbortSignal | undefined): { signal: AbortSignal } | undefined {
  return signal ? { signal } : undefined
}

export function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}
