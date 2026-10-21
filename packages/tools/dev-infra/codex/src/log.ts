import { createLogger, type Logger } from './deps.js'

/**
 * Counts and codes only. Paths, patterns, task text and file bytes are not
 * fields, so a caller cannot attach a body without changing this type.
 */
export interface LogFields {
  code: string
  dry_run: boolean
  files?: number
  matches?: number
  engine?: 'lsp' | 'ast-grep'
}

export function note(logger: Logger | undefined, event: string, fields: LogFields): void {
  const payload: Record<string, unknown> = { code: fields.code, dry_run: fields.dry_run }
  if (fields.files !== undefined) payload.files = fields.files
  if (fields.matches !== undefined) payload.matches = fields.matches
  if (fields.engine !== undefined) payload.engine = fields.engine
  ;(logger ?? createLogger()).info(event, payload)
}
