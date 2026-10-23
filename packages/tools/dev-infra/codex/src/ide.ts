import { stat } from 'node:fs/promises'
import type { Logger, ToolContext, ToolDefinition, ToolResultBody } from './deps.js'
import { defineTool, grantRootedArgs, withGrantRoots } from './deps.js'
import { IdeOpenArgsSchema, ideOpenCapability, jsonSchema, type IdeOpenArgs } from './capabilities.js'
import { recall, remember, requireLiveKey } from './idempotency.js'
import { systemIde } from './ide-launcher.js'
import { note } from './log.js'
import { contained, mapErrno, relativeTo, resolveInside } from './paths.js'
import { applied, failed, preview, unchanged } from './result.js'

const EDITORS = new Set(['code', 'idea'])

export interface IdeLauncher {
  open(input: {
    editor: 'code' | 'idea'
    project: string
    signal: AbortSignal | undefined
  }): Promise<{ ok: true; session: string | null } | { ok: false; code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT'; explanation: string }>
  close(
    session: string,
    signal: AbortSignal | undefined,
  ): Promise<{ ok: true } | { ok: false; code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT'; explanation: string }>
}

/** A launcher that records nothing and starts no IDE process; the server uses `systemIde` (ide-launcher.ts). */
export function disconnectedIde(): IdeLauncher {
  return {
    async open() {
      return { ok: false, code: 'E_UNSUPPORTED', explanation: 'this build does not launch an IDE' }
    },
    async close() {
      return { ok: false, code: 'E_UNSUPPORTED', explanation: 'this build does not launch an IDE' }
    },
  }
}

function finish(
  scopeArgs: IdeOpenArgs,
  ctx: ToolContext,
  body: ToolResultBody,
  logger: Logger | undefined,
  store: boolean,
  after?: unknown,
): ToolResultBody {
  const result = after === undefined ? body : { ...body, after }
  note(logger, 'ide.open', { code: result.error?.code ?? 'ok', dry_run: result.dry_run })
  if (!store) return result
  return remember('dev.ide.open', ctx.dryRun, ctx.idempotencyKey, scopeArgs, result)
}

export async function executeIdeOpen(
  args: IdeOpenArgs,
  ctx: ToolContext,
  launcher: IdeLauncher,
  logger?: Logger,
): Promise<ToolResultBody> {
  const cached = recall('dev.ide.open', ctx.dryRun, ctx.idempotencyKey, args)
  if (cached.status === 'hit') return cached.result
  if (cached.status === 'mismatch') return cached.result
  const missing = requireLiveKey(ctx.dryRun, ctx.idempotencyKey)
  if (missing) return missing
  if (ctx.signal?.aborted) return finish(args, ctx, failed(ctx.dryRun, 'E_TIMEOUT', 'the call was aborted'), logger, true)

  if (!EDITORS.has(args.editor)) {
    return finish(args, ctx, failed(ctx.dryRun, 'E_UNSUPPORTED', 'the IDE is not supported'), logger, true)
  }
  const editor = args.editor as 'code' | 'idea'

  let project: string
  try {
    project = await resolveInside(args.roots, args.project)
    const info = await stat(project)
    if (!info.isDirectory()) {
      return finish(args, ctx, failed(ctx.dryRun, 'E_UNSUPPORTED', 'the project path is not a directory'), logger, true)
    }
  } catch (error) {
    const mapped = mapErrno(error)
    if (mapped) return finish(args, ctx, failed(ctx.dryRun, mapped.code, mapped.explanation), logger, true)
    throw error
  }

  let shown = '.'
  for (const root of args.roots) {
    try {
      const resolved = await resolveInside([root], root)
      if (contained(resolved, project)) {
        shown = relativeTo(resolved, project)
        break
      }
    } catch {
      // A root that does not exist yet is not the display root.
    }
  }
  const plan = { editor, project: shown }

  if (args.undo_handle) {
    if (ctx.dryRun) return finish(args, ctx, preview({ session: args.undo_handle }, { closed: true }), logger, true)
    const closed = await launcher.close(args.undo_handle, ctx.signal)
    if (!closed.ok) return finish(args, ctx, failed(false, closed.code, closed.explanation), logger, true)
    return finish(args, ctx, applied({ session: args.undo_handle }, { closed: true }, args.undo_handle), logger, true)
  }

  if (ctx.dryRun) return finish(args, ctx, preview(null, plan), logger, true)
  const opened = await launcher.open({ editor, project, signal: ctx.signal })
  if (!opened.ok) return finish(args, ctx, failed(false, opened.code, opened.explanation), logger, true)
  if (opened.session === null) return finish(args, ctx, unchanged(false, null, 'the editor runs on its own; close its window to undo'), logger, true, plan)
  return finish(args, ctx, applied(null, plan, opened.session), logger, true)
}

export function createIdeOpen(launcher: IdeLauncher = disconnectedIde(), logger?: Logger): ToolDefinition {
  return defineTool({
    id: ideOpenCapability.id,
    description: 'Open a project folder in VS Code or IntelliJ IDEA.',
    tier: ideOpenCapability.tier,
    rungs: ideOpenCapability.rungs,
    dry_run: ideOpenCapability.dry_run,
    idempotency_key: ideOpenCapability.idempotency_key ?? 'dev.ide.open',
    tier_escalation: ideOpenCapability.tier_escalation,
    // T-025: the published schema has no roots; the run adds the harness grant's.
    args: grantRootedArgs({
      parse(input: unknown): IdeOpenArgs {
        return IdeOpenArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return jsonSchema(
          {
            editor: { type: 'string', minLength: 1, maxLength: 32 },
            project: { type: 'string', minLength: 1 },
            roots: { type: 'array', items: { type: 'string' }, minItems: 1 },
            undo_handle: { type: 'string', minLength: 1 },
          },
          ['editor', 'project', 'roots'],
        )
      },
    }),
    async run(args, ctx) {
      return executeIdeOpen(IdeOpenArgsSchema.parse(withGrantRoots(args, ctx.grant)), ctx, launcher, logger)
    },
  })
}

export const ideOpen = createIdeOpen(systemIde())
