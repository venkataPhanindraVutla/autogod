import type { Capability } from '../../../../capability-spec/src/index.js'
import {
  createLogger,
  defineTool,
  reportTier,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResultBody,
  type TriggerId,
} from '../../../../shared/src/index.js'
import {
  cloneCapability,
  commitCapability,
  prCreateCapability,
  prViewCapability,
  pushCapability,
  resolveCapability,
} from './capabilities.js'
import { executeClone } from './clone.js'
import { executeCommit } from './commit.js'
import { withIdempotency } from './idempotency.js'
import { executePrCreate, executePrView } from './pr.js'
import { executePush } from './push.js'
import { failed } from './result.js'
import { executeResolve } from './resolve.js'
import type { GitRemote } from './remote.js'
import { createShellRunner, type CommandRunner } from './runner.js'
import {
  ArgsError,
  cloneJsonSchema,
  commitJsonSchema,
  parseClone,
  parseCommit,
  parsePrCreate,
  parsePrView,
  parsePush,
  parseResolve,
  prCreateJsonSchema,
  prViewJsonSchema,
  pushJsonSchema,
  resolveJsonSchema,
} from './schema.js'

export interface GitDeps {
  runner?: CommandRunner
  logger?: Logger
  remote?: GitRemote
}

export { cloneCapability, commitCapability, prCreateCapability, prViewCapability, pushCapability, resolveCapability }

function log(logger: Logger, id: string, result: ToolResultBody): void {
  const before = result.before
  const tier =
    before && typeof before === 'object' && 'tier' in before && typeof before.tier === 'number' ? before.tier : undefined
  logger.info(id, {
    ok: result.ok,
    dry_run: result.dry_run,
    ...(result.error ? { code: result.error.code } : {}),
    ...(tier === undefined ? {} : { tier }),
  })
}

function reported(result: ToolResultBody): ToolResultBody {
  const before = result.before
  if (typeof before !== 'object' || before === null) return result
  const { tier, escalations } = before as { tier?: unknown; escalations?: unknown }
  if (tier !== 0 && tier !== 1 && tier !== 2 && tier !== 3) return result
  const triggers = Array.isArray(escalations) ? (escalations as TriggerId[]) : []
  return reportTier(result, { tier, triggers })
}

function bind(
  capability: Capability,
  description: string,
  parse: (input: unknown) => unknown,
  json: () => Record<string, unknown>,
  execute: (
    args: never,
    ctx: ToolContext,
    deps: { runner: CommandRunner; remote?: GitRemote },
  ) => Promise<ToolResultBody>,
  deps: { runner: CommandRunner; logger: Logger; remote?: GitRemote },
): ToolDefinition {
  return defineTool({
    id: capability.id,
    description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? capability.id,
    tier_escalation: capability.tier_escalation,
    args: { parse, toJSONSchema: json },
    async run(input, ctx) {
      let args: unknown
      try {
        args = parse(input)
      } catch (error) {
        if (!(error instanceof ArgsError)) throw error
        const result = failed(ctx.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema', null)
        log(deps.logger, capability.id, result)
        return result
      }
      const run = (): Promise<ToolResultBody> => execute(args as never, ctx, { runner: deps.runner, remote: deps.remote })
      // A read has nothing to replay and needs no key.
      const ran = capability.tier === 0 ? await run() : await withIdempotency(capability.id, args, ctx, run)
      // A dry run reports the tier and triggers the tool computed (carried in `before`), for the tier probe.
      const result = ctx.dryRun ? reported(ran) : ran
      log(deps.logger, capability.id, result)
      return result
    },
  })
}

export function createGitTools(options?: GitDeps): {
  clone: ToolDefinition
  commit: ToolDefinition
  push: ToolDefinition
  resolve: ToolDefinition
  prCreate: ToolDefinition
  prView: ToolDefinition
  tools: readonly ToolDefinition[]
} {
  const deps = {
    runner: options?.runner ?? createShellRunner(),
    logger: options?.logger ?? createLogger(),
    remote: options?.remote,
  }
  const clone = bind(
    cloneCapability,
    'Initialize a local repository, or clone through a fake git/gh boundary. A network remote is not contacted.',
    parseClone,
    cloneJsonSchema,
    executeClone,
    deps,
  )
  const commit = bind(
    commitCapability,
    'Status, branch, stage, and commit inside a granted repository. Staging is blocked when a secret is detected.',
    parseCommit,
    commitJsonSchema,
    executeCommit,
    deps,
  )
  const push = bind(
    pushCapability,
    'Fetch, pull, push, or sync through a fake boundary. Force push is tier 3 and does not run without confirmation.',
    parsePush,
    pushJsonSchema,
    executePush,
    deps,
  )
  const resolve = bind(
    resolveCapability,
    'Apply a conflict resolution, run the test command, and stage only if the tests pass.',
    parseResolve,
    resolveJsonSchema,
    executeResolve,
    deps,
  )
  const prCreate = bind(
    prCreateCapability,
    'Open a GitHub pull request through gh. Draft by default. title and body may carry untrusted text, so the taint gate applies to them. Dry run shows the gh argv and the diff summary and creates nothing.',
    parsePrCreate,
    prCreateJsonSchema,
    executePrCreate,
    deps,
  )
  const prView = bind(
    prViewCapability,
    'Read a pull request through gh. The title it returns is untrusted remote content.',
    parsePrView,
    prViewJsonSchema,
    executePrView,
    deps,
  )
  return { clone, commit, push, resolve, prCreate, prView, tools: [clone, commit, push, resolve, prCreate, prView] }
}

export const gitTools = createGitTools().tools
