import type { Capability } from '../../../../capability-spec/src/index.js'
import {
  createLogger,
  defineTool,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResultBody,
} from '../../../../shared/src/index.js'
import { cloneCapability, commitCapability, pushCapability, resolveCapability } from './capabilities.js'
import { executeClone } from './clone.js'
import { executeCommit } from './commit.js'
import { withIdempotency } from './idempotency.js'
import { executePush } from './push.js'
import { failed } from './result.js'
import { executeResolve } from './resolve.js'
import type { GitRemote } from './remote.js'
import { createShellRunner, type CommandRunner } from './runner.js'
import { ArgsError, cloneJsonSchema, commitJsonSchema, parseClone, parseCommit, parsePush, parseResolve, pushJsonSchema, resolveJsonSchema } from './schema.js'

export interface GitDeps {
  runner?: CommandRunner
  logger?: Logger
  remote?: GitRemote
}

export { cloneCapability, commitCapability, pushCapability, resolveCapability }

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
    dry_run: true,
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
      const result = await withIdempotency(capability.id, args, ctx, () =>
        execute(args as never, ctx, { runner: deps.runner, remote: deps.remote }),
      )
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
  return { clone, commit, push, resolve, tools: [clone, commit, push, resolve] }
}

export const gitTools = createGitTools().tools
