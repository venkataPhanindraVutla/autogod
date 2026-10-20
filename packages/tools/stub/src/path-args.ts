import path from 'node:path'
import type { ArgsSchema } from '@omnis/shared'

export function pathArgs(id: string): ArgsSchema {
  return {
    parse(input: unknown): { path: string; roots: string[] } {
      if (typeof input !== 'object' || input === null || Array.isArray(input)) {
        throw new Error(`${id} arguments must be an object`)
      }
      const record = input as { path?: unknown; roots?: unknown }
      const filePath = record.path
      if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
        throw new Error(`${id} requires a non-empty string path`)
      }
      if (!Array.isArray(record.roots) || record.roots.length === 0) {
        throw new Error(`${id} requires granted roots`)
      }
      const roots: string[] = []
      for (const root of record.roots) {
        if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) {
          throw new Error(`${id} requires granted roots`)
        }
        roots.push(root)
      }
      return { path: filePath, roots }
    },
    toJSONSchema(): Record<string, unknown> {
      return {
        type: 'object',
        properties: {
          path: { type: 'string' },
          roots: { type: 'array', items: { type: 'string' }, minItems: 1 },
        },
        required: ['path', 'roots'],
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
