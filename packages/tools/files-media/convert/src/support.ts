import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { ToolResult } from '../../../../capability-spec/src/index.js'
import type { Logger, ToolContext } from '../../../../shared/src/index.js'
import { OmnisError } from '../../../../shared/src/index.js'
import {
  commitJournal,
  openJournal,
  rememberExisting,
  rememberNew,
  rollbackJournal,
} from './journal.js'
import { appliedResult, failedResult } from './result.js'
import { OUTSIDE_ROOT, confine } from './roots.js'
import type { ErrorCode } from '../../../../capability-spec/src/index.js'

export interface CacheEntry {
  fingerprint: string
  result: ToolResult
}

export function cacheKey(ctx: ToolContext): string {
  return `${ctx.dryRun ? 'dry' : 'live'}\0${ctx.idempotencyKey ?? ''}`
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex')
}

export function lookup(
  cache: Map<string, CacheEntry>,
  ctx: ToolContext,
  stamp: string,
): ToolResult | 'miss' | 'conflict' {
  if (!ctx.idempotencyKey) return 'miss'
  const hit = cache.get(cacheKey(ctx))
  if (!hit) return 'miss'
  if (hit.fingerprint !== stamp) return 'conflict'
  return hit.result
}

export function store(cache: Map<string, CacheEntry>, ctx: ToolContext, stamp: string, result: ToolResult): ToolResult {
  if (ctx.idempotencyKey && (result.ok || result.error?.code === 'E_PARTIAL')) {
    cache.set(cacheKey(ctx), { fingerprint: stamp, result })
  }
  return result
}

export function report(logger: Logger, event: string, ctx: ToolContext, fields: Record<string, unknown>, result: ToolResult): ToolResult {
  const line = { ...fields, dry_run: ctx.dryRun, ok: result.ok, code: result.error?.code ?? null }
  if (result.ok) logger.info(event, line)
  else logger.error(event, line)
  return result
}

export function schemaFailure(ctx: ToolContext): ToolResult {
  return failedResult({
    dryRun: ctx.dryRun,
    code: 'E_UNSUPPORTED',
    explanation: 'arguments do not match the schema',
  })
}

export function keyFailure(): ToolResult {
  return failedResult({
    dryRun: false,
    code: 'E_UNSUPPORTED',
    explanation: 'a mutation requires an idempotency key on the call',
  })
}

export function timeoutFailure(ctx: ToolContext): ToolResult {
  return failedResult({
    dryRun: ctx.dryRun,
    code: 'E_TIMEOUT',
    explanation: 'the conversion timed out',
  })
}

export async function requireFile(filePath: string, roots: readonly string[]): Promise<'ok' | 'outside' | 'denied'> {
  const gated = await confine(filePath, roots)
  if (!gated.ok) return 'outside'
  const kind = await statKind(gated.path)
  return kind === 'file' ? 'ok' : 'denied'
}

export async function requireDir(filePath: string, roots: readonly string[]): Promise<'ok' | 'outside' | 'denied'> {
  const gated = await confine(filePath, roots)
  if (!gated.ok) return 'outside'
  return (await statKind(gated.path)) === 'dir' ? 'ok' : 'denied'
}

export async function outputState(filePath: string): Promise<'missing' | 'file' | 'blocked'> {
  const kind = await statKind(filePath)
  if (kind === 'missing') return 'missing'
  if (kind === 'file') return 'file'
  return 'blocked'
}

/**
 * Dry run returns the preview and does not open a journal. A live call
 * backs up an existing output, runs the adapter, and only then commits
 * the undo journal.
 */
export async function writeOutput(options: {
  ctx: ToolContext
  roots: readonly string[]
  parentDir: string
  output: string
  before: unknown
  preview: unknown
  liveAfter: unknown
  apply: (signal: AbortSignal | undefined) => Promise<void>
  /** Read-back after the output exists; a string is a mismatch and yields E_PARTIAL with the undo handle. */
  verify?: (signal: AbortSignal | undefined) => Promise<{ mismatch: string; observed: unknown } | null>
}): Promise<ToolResult> {
  const gated = await confine(options.output, options.roots)
  if (!gated.ok) {
    return failedResult({
      dryRun: options.ctx.dryRun,
      code: 'E_DENIED',
      explanation: OUTSIDE_ROOT,
    })
  }
  const output = gated.path
  if (options.ctx.dryRun) {
    return appliedResult({ dryRun: true, before: options.before, after: options.preview, undo: null })
  }
  const journal = await openJournal(options.parentDir)
  const kind = await statKind(output)
  if (kind === 'denied' || kind === 'dir') {
    await rollbackJournal(journal)
    return failedResult({
      dryRun: false,
      code: 'E_DENIED',
      explanation: 'the output path cannot be replaced',
      before: options.before,
    })
  }
  if (kind === 'missing') rememberNew(journal, output)
  else if ((await rememberExisting(journal, output)) !== 'backed') {
    await rollbackJournal(journal)
    return failedResult({
      dryRun: false,
      code: 'E_DENIED',
      explanation: 'the existing output could not be backed up',
      before: options.before,
    })
  }
  if (options.ctx.signal?.aborted) {
    await rollbackJournal(journal)
    return timeoutFailure(options.ctx)
  }
  try {
    await options.apply(options.ctx.signal)
  } catch (error) {
    const mapped = mapError(error)
    const rolled = await rollbackJournal(journal)
    if (rolled) {
      return failedResult({ dryRun: false, code: mapped.code, explanation: mapped.explanation, before: options.before })
    }
    const undo = await commitJournal(journal)
    return failedResult({
      dryRun: false,
      code: 'E_PARTIAL',
      explanation: 'the converter failed and the rollback did not complete',
      before: options.before,
      undo,
    })
  }
  if ((await statKind(output)) === 'missing') {
    const rolled = await rollbackJournal(journal)
    if (rolled) {
      return failedResult({
        dryRun: false,
        code: 'E_UNSUPPORTED',
        explanation: 'the converter did not create the output',
        before: options.before,
      })
    }
    const undo = await commitJournal(journal)
    return failedResult({
      dryRun: false,
      code: 'E_PARTIAL',
      explanation: 'the converter did not create the output and the rollback did not complete',
      before: options.before,
      undo,
    })
  }
  const bad = options.verify ? await options.verify(options.ctx.signal) : null
  const undo = await commitJournal(journal)
  if (bad) {
    return failedResult({
      dryRun: false,
      code: 'E_PARTIAL',
      explanation: bad.mismatch,
      before: options.before,
      after: bad.observed,
      undo,
    })
  }
  return appliedResult({ dryRun: false, before: options.before, after: options.liveAfter, undo })
}

function mapError(error: unknown): { code: ErrorCode; explanation: string } {
  if (error instanceof OmnisError && isCode(error.code)) {
    return { code: error.code, explanation: error.message }
  }
  return { code: 'E_UNSUPPORTED', explanation: 'the converter failed before it confirmed the output' }
}

function isCode(code: string): code is ErrorCode {
  return code === 'E_UNSUPPORTED' || code === 'E_DENIED' || code === 'E_TIMEOUT' || code === 'E_PARTIAL'
}

async function statKind(filePath: string): Promise<'file' | 'dir' | 'missing' | 'denied'> {
  try {
    const info = await stat(filePath)
    return info.isDirectory() ? 'dir' : 'file'
  } catch (error) {
    const code = errno(error)
    if (code === 'ENOENT') return 'missing'
    return 'denied'
  }
}

function errno(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stable(inner)}`).join(',')}}`
}
