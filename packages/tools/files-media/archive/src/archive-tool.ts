import { createHash } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import { CapabilitySchema } from '../../../../capability-spec/src/index.js'
import { createLogger, defineTool } from '../../../../shared/src/index.js'
import type { ToolResult } from '../../../../capability-spec/src/index.js'
import type { Logger, ToolContext } from '../../../../shared/src/index.js'
import {
  commitJournal,
  openJournal,
  rememberExisting,
  rememberNew,
  rollbackJournal,
  undoJournal,
} from './journal.js'
import { createPlan, extractPlan, listArgv, preflight, selectEngine } from './plan.js'
import type { PublicPlan } from './plan.js'
import { appliedResult, failedResult } from './result.js'
import { OUTSIDE_ROOT, confine } from './roots.js'
import { ArchiveArgsSchema, isSafeMember, packedPaths } from './schema.js'
import type { ArchiveArgs } from './schema.js'
import { createSpawnArchiveAdapter } from './spawn.js'
import type { ArchiveAdapter } from './spawn.js'

const IDEMPOTENCY = 'files.archive.run'

interface CacheEntry {
  fingerprint: string
  result: ToolResult
}

interface Deps {
  adapter: ArchiveAdapter
  logger: Logger
  cache: Map<string, CacheEntry>
  roots: readonly string[]
}

export function createArchiveTool(options?: {
  adapter?: ArchiveAdapter
  logger?: Logger
  roots?: readonly string[]
}) {
  const capability = CapabilitySchema.parse({
    id: 'files.archive.run',
    tier: 1,
    rungs: ['T0'],
    dry_run: true,
    idempotency_key: IDEMPOTENCY,
    tier_escalation: [{ trigger: 'path_outside_root', raise_to: 3 }],
  })
  const deps: Deps = {
    adapter: options?.adapter ?? createSpawnArchiveAdapter(),
    logger: options?.logger ?? createLogger(),
    cache: new Map(),
    roots: options?.roots ?? [],
  }
  return defineTool({
    id: capability.id,
    description:
      'Create or extract zip, tar, tar.gz, and 7z archives. RAR archives can be extracted; RAR creation is unsupported.',
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? IDEMPOTENCY,
    tier_escalation: capability.tier_escalation,
    args: {
      parse(input: unknown) {
        return ArchiveArgsSchema.parse(input)
      },
      toJSONSchema() {
        return ArchiveArgsSchema.toJSONSchema() as Record<string, unknown>
      },
    },
    run(args, ctx) {
      return runArchive(args, ctx, deps)
    },
  })
}

export function undoArchive(handle: string): Promise<ToolResult> {
  return undoJournal(handle)
}

async function runArchive(args: unknown, ctx: ToolContext, deps: Deps): Promise<ToolResult> {
  const parsed = ArchiveArgsSchema.safeParse(args)
  if (!parsed.success) {
    return report(deps, ctx, parsedShape(args), failedResult({
      dryRun: ctx.dryRun,
      code: 'E_UNSUPPORTED',
      explanation: 'arguments do not match the schema',
    }))
  }
  const input = parsed.data
  if (ctx.signal?.aborted) {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_TIMEOUT',
      explanation: 'the archive operation timed out',
    }))
  }
  if (!ctx.dryRun && !ctx.idempotencyKey) {
    return report(deps, ctx, input, failedResult({
      dryRun: false,
      code: 'E_UNSUPPORTED',
      explanation: 'a mutation requires an idempotency key on the call',
    }))
  }

  const blocked = preflight(input)
  if (blocked) return report(deps, ctx, input, failedResult({ dryRun: ctx.dryRun, ...blocked }))

  const located = await locate(input, deps.roots)
  if (!located.ok) {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: OUTSIDE_ROOT,
    }))
  }
  const stamp = fingerprint(input, located.archive, located.sources, located.destination)
  if (ctx.idempotencyKey) {
    const hit = deps.cache.get(cacheKey(ctx))
    if (hit) {
      if (hit.fingerprint !== stamp) {
        return report(deps, ctx, input, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'idempotency key was already used with different arguments',
        }))
      }
      return hit.result
    }
  }

  if (input.action === 'create') {
    return createArchive(input, located.archive, located.sources, stamp, ctx, deps)
  }
  return extractArchive(input, located.archive, located.destination, stamp, ctx, deps)
}

async function locate(
  input: ArchiveArgs,
  roots: readonly string[],
): Promise<{ ok: true; archive: string; sources: string[]; destination: string } | { ok: false }> {
  if (input.action === 'create') {
    const dest = await confine(input.dest ?? '', roots)
    if (!dest.ok) return { ok: false }
    const sources: string[] = []
    for (const source of packedPaths(input.source)) {
      const gated = await confine(source, roots)
      if (!gated.ok) return { ok: false }
      sources.push(gated.path)
    }
    return { ok: true, archive: dest.path, sources, destination: '' }
  }
  const source = await confine(typeof input.source === 'string' ? input.source : '', roots)
  if (!source.ok) return { ok: false }
  const destination = await confine(input.destination ?? '', roots)
  if (!destination.ok) return { ok: false }
  return { ok: true, archive: source.path, sources: [], destination: destination.path }
}

async function createArchive(
  input: ArchiveArgs,
  archive: string,
  sources: string[],
  stamp: string,
  ctx: ToolContext,
  deps: Deps,
): Promise<ToolResult> {
  if (sources.includes(archive)) {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: 'the archive path is also a source',
    }))
  }
  for (const source of sources) {
    const kind = await statKind(source)
    if (kind === 'missing' || kind === 'denied') {
      return report(deps, ctx, input, failedResult({
        dryRun: ctx.dryRun,
        code: 'E_DENIED',
        explanation: 'a source path is not readable',
      }))
    }
  }
  const parent = await statKind(path.dirname(archive))
  if (parent !== 'dir') {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: 'the archive directory is not writable',
    }))
  }
  const existing = await statKind(archive)
  if (existing === 'denied' || existing === 'dir') {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: 'the archive path cannot be replaced',
    }))
  }
  const plan = createPlan(input, archive, sources)
  const before = { output_exists: existing === 'file' }
  const preview = {
    action: 'create' as const,
    format: input.format,
    engine: plan.engine,
    encrypted: input.passphrase !== undefined,
    argv: plan.argv,
    output: archive,
  }
  if (ctx.dryRun) {
    return store(deps, ctx, stamp, report(deps, ctx, input, appliedResult({
      dryRun: true,
      before,
      after: preview,
      undo: null,
    })))
  }

  const journal = await openJournal(path.dirname(archive))
  const staged = await stage(journal, plan.outputs)
  if (staged !== 'ok') {
    await rollbackJournal(journal)
    return report(deps, ctx, input, failedResult({
      dryRun: false,
      code: 'E_DENIED',
      explanation: 'the existing archive could not be backed up',
    }))
  }
  if (ctx.signal?.aborted) {
    await rollbackJournal(journal)
    return report(deps, ctx, input, failedResult({
      dryRun: false,
      code: 'E_TIMEOUT',
      explanation: 'the archive operation timed out',
    }))
  }
  const applied = await deps.adapter.apply(plan, input.passphrase, ctx.signal)
  if (!applied.ok) return rollbackFailure(deps, ctx, input, journal, before, applied.code, applied.explanation)
  if (!(await exists(archive))) {
    return rollbackFailure(deps, ctx, input, journal, before, 'E_UNSUPPORTED', 'the archive command did not create the output')
  }
  const undo = await commitJournal(journal)
  return store(deps, ctx, stamp, report(deps, ctx, input, appliedResult({
    dryRun: false,
    before,
    after: {
      action: 'create',
      format: input.format,
      engine: plan.engine,
      encrypted: input.passphrase !== undefined,
      output: archive,
    },
    undo,
  })))
}

async function extractArchive(
  input: ArchiveArgs,
  archive: string,
  destination: string,
  stamp: string,
  ctx: ToolContext,
  deps: Deps,
): Promise<ToolResult> {
  const archiveKind = await statKind(archive)
  if (archiveKind !== 'file') {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: 'the archive is not readable',
    }))
  }
  if ((await statKind(destination)) !== 'dir') {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_DENIED',
      explanation: 'the destination directory is not writable',
    }))
  }
  const engine = selectEngine(input.format, input.passphrase !== undefined)
  const listed = await deps.adapter.list(
    { engine, command: engine, argv: listArgv(engine, archive), outputs: [archive] },
    input.passphrase,
    ctx.signal,
  )
  if (!listed.ok) {
    return report(deps, ctx, input, failedResult({ dryRun: ctx.dryRun, code: listed.code, explanation: listed.explanation }))
  }
  const normalized = unique(listed.members.map(normalizeMember).filter((member) => member.length > 0))
  const requested = input.members ? unique(input.members.map(normalizeMember)) : normalized
  if (requested.length === 0) {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_UNSUPPORTED',
      explanation: 'the archive has no members',
    }))
  }
  const present: string[] = []
  const missing: string[] = []
  const known = new Set(normalized)
  for (const member of requested) {
    if (!isSafeMember(member)) {
      return report(deps, ctx, input, failedResult({
        dryRun: ctx.dryRun,
        code: 'E_DENIED',
        explanation: 'the archive listing has a member outside the destination',
      }))
    }
    if (known.has(member)) present.push(member)
    else missing.push(member)
  }
  if (!input.members) {
    for (const member of normalized) {
      if (!isSafeMember(member)) {
        return report(deps, ctx, input, failedResult({
          dryRun: ctx.dryRun,
          code: 'E_DENIED',
          explanation: 'the archive listing has a member outside the destination',
        }))
      }
    }
  }
  if (present.length === 0) {
    return report(deps, ctx, input, failedResult({
      dryRun: ctx.dryRun,
      code: 'E_UNSUPPORTED',
      explanation: 'the archive does not contain the requested members',
    }))
  }
  const outputs: string[] = []
  for (const member of present) {
    const full = path.resolve(destination, member)
    if (full !== destination && !full.startsWith(destination + path.sep)) {
      return report(deps, ctx, input, failedResult({
        dryRun: ctx.dryRun,
        code: 'E_DENIED',
        explanation: 'the archive listing has a member outside the destination',
      }))
    }
    const gated = await confine(full, deps.roots)
    if (!gated.ok) {
      return report(deps, ctx, input, failedResult({
        dryRun: ctx.dryRun,
        code: 'E_DENIED',
        explanation: OUTSIDE_ROOT,
      }))
    }
    outputs.push(gated.path)
  }
  const plan: PublicPlan = extractPlan(input, archive, destination, present, outputs)
  const before = { destination, replacing: await existingOutputs(outputs) }
  if (ctx.dryRun) {
    return store(deps, ctx, stamp, report(deps, ctx, input, appliedResult({
      dryRun: true,
      before,
      after: {
        action: 'extract',
        format: input.format,
        engine: plan.engine,
        encrypted: input.passphrase !== undefined,
        argv: plan.argv,
        members: present,
        missing,
      },
      undo: null,
    })))
  }
  const journal = await openJournal(destination)
  if ((await stage(journal, outputs)) !== 'ok') {
    await rollbackJournal(journal)
    return report(deps, ctx, input, failedResult({
      dryRun: false,
      code: 'E_DENIED',
      explanation: 'an existing file could not be backed up',
    }))
  }
  const applied = await deps.adapter.apply(plan, input.passphrase, ctx.signal)
  if (!applied.ok) return rollbackFailure(deps, ctx, input, journal, before, applied.code, applied.explanation)
  for (const output of outputs) {
    if (!(await exists(output))) {
      return rollbackFailure(deps, ctx, input, journal, before, 'E_UNSUPPORTED', 'the archive command did not create the output')
    }
  }
  const undo = await commitJournal(journal)
  const after = {
    action: 'extract' as const,
    format: input.format,
    engine: plan.engine,
    encrypted: input.passphrase !== undefined,
    written: outputs,
  }
  if (missing.length > 0) {
    return store(deps, ctx, stamp, report(deps, ctx, input, failedResult({
      dryRun: false,
      code: 'E_PARTIAL',
      explanation: `extracted ${present.length} of ${present.length + missing.length} requested members`,
      before,
      after,
      undo,
    })))
  }
  return store(deps, ctx, stamp, report(deps, ctx, input, appliedResult({
    dryRun: false,
    before,
    after,
    undo,
  })))
}

async function rollbackFailure(
  deps: Deps,
  ctx: ToolContext,
  input: ArchiveArgs,
  journal: Awaited<ReturnType<typeof openJournal>>,
  before: unknown,
  code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT' | 'E_PARTIAL',
  explanation: string,
): Promise<ToolResult> {
  const rolled = await rollbackJournal(journal)
  if (rolled) {
    return report(deps, ctx, input, failedResult({ dryRun: false, code, explanation, before }))
  }
  const undo = await commitJournal(journal)
  return report(deps, ctx, input, failedResult({
    dryRun: false,
    code: 'E_PARTIAL',
    explanation: 'the archive command failed and the rollback did not complete',
    before,
    undo,
  }))
}

async function stage(journal: Awaited<ReturnType<typeof openJournal>>, outputs: string[]): Promise<'ok' | 'denied'> {
  for (const output of outputs) {
    const kind = await statKind(output)
    if (kind === 'denied') return 'denied'
    if (kind === 'missing') {
      rememberNew(journal, output)
      continue
    }
    const backed = await rememberExisting(journal, output)
    if (backed !== 'backed') return 'denied'
  }
  return 'ok'
}

async function existingOutputs(outputs: string[]): Promise<string[]> {
  const found: string[] = []
  for (const output of outputs) {
    if (await exists(output)) found.push(output)
  }
  return found
}

function store(deps: Deps, ctx: ToolContext, stamp: string, result: ToolResult): ToolResult {
  if (ctx.idempotencyKey && (result.ok || result.error?.code === 'E_PARTIAL')) {
    deps.cache.set(cacheKey(ctx), { fingerprint: stamp, result })
  }
  return result
}

function report(deps: Deps, ctx: ToolContext, input: { action?: string; format?: string }, result: ToolResult): ToolResult {
  const fields = {
    action: input.action ?? null,
    format: input.format ?? null,
    dry_run: ctx.dryRun,
    ok: result.ok,
    code: result.error?.code ?? null,
  }
  if (result.ok) deps.logger.info('files.archive.run', fields)
  else deps.logger.error('files.archive.run', fields)
  return result
}

function parsedShape(args: unknown): { action?: string; format?: string } {
  if (typeof args !== 'object' || args === null) return {}
  const body = args as { action?: unknown; format?: unknown }
  return {
    action: typeof body.action === 'string' ? body.action : undefined,
    format: typeof body.format === 'string' ? body.format : undefined,
  }
}

function cacheKey(ctx: ToolContext): string {
  return `${ctx.dryRun ? 'dry' : 'live'}\0${ctx.idempotencyKey ?? ''}`
}

function fingerprint(input: ArchiveArgs, archive: string, sources: string[], destination: string | undefined): string {
  const body = {
    action: input.action,
    format: input.format,
    archive,
    sources,
    destination: destination ?? null,
    members: input.members ?? null,
    compression_level: input.compression_level ?? null,
    passphrase:
      input.passphrase === undefined ? null : createHash('sha256').update(input.passphrase).digest('hex'),
  }
  return createHash('sha256').update(stable(body)).digest('hex')
}

function stable(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((item) => stable(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right))
  return `{${entries.map(([key, inner]) => `${JSON.stringify(key)}:${stable(inner)}`).join(',')}}`
}

function normalizeMember(member: string): string {
  let next = member.startsWith('./') ? member.slice(2) : member
  if (next.endsWith('/')) next = next.slice(0, -1)
  return next
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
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

async function exists(filePath: string): Promise<boolean> {
  const kind = await statKind(filePath)
  return kind === 'file' || kind === 'dir'
}

function errno(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}
