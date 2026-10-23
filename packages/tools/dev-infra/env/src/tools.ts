import { defineCapability, type DefinedCapability, type TierEscalation } from '@omnis/capability-spec'
import { defineTool, reportTier, type ToolContext, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import type { HelperCall, PlatformOs } from '@omnis/shared/platform'
import type { z } from 'zod'
import { computedFor, resetNotes } from './gate.js'
import { commandRunner, type CommandRunner } from './invoke.js'
import { withIdempotency } from './idempotency.js'
import { logOutcome } from './log.js'
import { executePkg } from './pkg.js'
import { executeEnv } from './profile.js'
import { failed } from './result.js'
import { executeRuntime } from './runtime.js'
import { asArgs, EnvArgsSchema, PATH_OUTSIDE, PkgArgsSchema, RuntimeArgsSchema, SYS_ELEVATED, SysArgsSchema, type EnvArgs, type PkgArgs, type RuntimeArgs, type SysArgs } from './schema.js'
import { executeSys } from './sys.js'

function bind<TArgs>(
  id: string,
  tier: 0 | 1 | 2 | 3,
  schema: z.ZodType,
  execute: (args: TArgs, ctx: ToolContext) => Promise<ToolResultBody>,
): (input: unknown, ctx: ToolContext) => Promise<ToolResultBody> {
  return async (input, ctx) => {
    let args: TArgs
    try {
      args = schema.parse(input) as TArgs
    } catch {
      const result = failed(ctx.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
      logOutcome(id, { tier, dry_run: ctx.dryRun, ok: false, code: 'E_UNSUPPORTED' })
      return result
    }
    const action = typeof args === 'object' && args !== null && 'action' in args && typeof args.action === 'string' ? args.action : undefined
    resetNotes(ctx)
    const result = await withIdempotency(id, args, ctx, async () => {
      const done = await execute(args, ctx)
      // ADR-0011: a dry run reports the tier and triggers it computed, wherever it ended, for the tier probe.
      return ctx.dryRun ? reportTier(done, computedFor(ctx, tier)) : done
    })
    logOutcome(id, { action, tier, dry_run: result.dry_run, ok: result.ok, code: result.error?.code })
    return result
  }
}

function publish<TArgs extends z.ZodType>(
  spec: {
    id: string
    description: string
    tier: 1 | 2
    args: TArgs
    escalation?: readonly TierEscalation[]
    execute: (args: z.infer<TArgs>, ctx: ToolContext) => Promise<ToolResultBody>
  },
): { capability: DefinedCapability<TArgs>; tool: ToolDefinition } {
  const capability = defineCapability({
    id: spec.id,
    tier: spec.tier,
    rungs: ['T0'],
    args: spec.args,
    dry_run: true,
    idempotency_key: spec.id,
    tier_escalation: spec.escalation ?? PATH_OUTSIDE,
  })
  const tool = defineTool({
    id: capability.id,
    description: spec.description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: true,
    idempotency_key: capability.idempotency_key ?? spec.id,
    tier_escalation: capability.tier_escalation,
    args: asArgs(spec.args),
    run: bind(spec.id, spec.tier, spec.args, spec.execute),
  })
  return { capability, tool }
}

export interface EnvToolSet {
  envSet: ToolDefinition
  runtime: ToolDefinition
  pkg: ToolDefinition
  sys: ToolDefinition
  tools: readonly ToolDefinition[]
}

/** `os` and `helper` are test seams: the OS to behave as, and the native helper that edits the Windows user environment. */
export function toolsWith(runner: CommandRunner, os?: PlatformOs, helper?: HelperCall): EnvToolSet {
  const envSet = publish({
    id: 'dev.env.set',
    description: 'Read or edit environment variables inside a managed block of a zsh or bash profile (target profile), or the user variables in HKCU\\Environment on Windows (target registry). The rest of a profile is left untouched; the previous bytes or value are journaled.',
    tier: 1,
    args: EnvArgsSchema,
    execute: (args: EnvArgs, ctx) => executeEnv(args, ctx, { ...(os ? { os } : {}), ...(helper ? { helper } : {}) }),
  })
  const runtime = publish({
    id: 'dev.env.runtime',
    description: 'Pin a language version with mise or create a project-local Python virtualenv. Global version managers are refused.',
    tier: 1,
    args: RuntimeArgsSchema,
    execute: (args: RuntimeArgs, ctx) => executeRuntime(args, ctx, runner),
  })
  const pkg = publish({
    id: 'dev.pkg.install',
    description: 'Install, update, pin, audit, or remove project packages with npm, pip, or cargo. pip stays inside a virtualenv.',
    tier: 1,
    args: PkgArgsSchema,
    execute: (args: PkgArgs, ctx) => executePkg(args, ctx, runner),
  })
  const sys = publish({
    id: 'dev.sys.install',
    description: 'Query or install system packages: Homebrew formulas on macOS; apt-get or dnf through pkexec on Linux (tier 3, root); winget on Windows (user scope tier 2, machine scope tier 3). A curl-pipe-to-shell installer is tier 3 and does not run without confirmation.',
    tier: 2,
    args: SysArgsSchema,
    escalation: [...PATH_OUTSIDE, ...SYS_ELEVATED],
    execute: (args: SysArgs, ctx) => executeSys(args, ctx, runner, os),
  })
  return {
    envSet: envSet.tool,
    runtime: runtime.tool,
    pkg: pkg.tool,
    sys: sys.tool,
    tools: [envSet.tool, runtime.tool, pkg.tool, sys.tool],
  }
}

const published = toolsWith(commandRunner)

export const envSetCapability = defineCapability({
  id: 'dev.env.set',
  tier: 1,
  rungs: ['T0'],
  args: EnvArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.env.set',
  tier_escalation: PATH_OUTSIDE,
})

export const runtimeCapability = defineCapability({
  id: 'dev.env.runtime',
  tier: 1,
  rungs: ['T0'],
  args: RuntimeArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.env.runtime',
  tier_escalation: PATH_OUTSIDE,
})

export const pkgCapability = defineCapability({
  id: 'dev.pkg.install',
  tier: 1,
  rungs: ['T0'],
  args: PkgArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.pkg.install',
  tier_escalation: PATH_OUTSIDE,
})

export const sysCapability = defineCapability({
  id: 'dev.sys.install',
  tier: 2,
  rungs: ['T0'],
  args: SysArgsSchema,
  dry_run: true,
  idempotency_key: 'dev.sys.install',
  tier_escalation: [...PATH_OUTSIDE, ...SYS_ELEVATED],
})

export const envSetTool = published.envSet
export const runtimeTool = published.runtime
export const pkgTool = published.pkg
export const sysTool = published.sys
export const envTools: readonly ToolDefinition[] = published.tools
