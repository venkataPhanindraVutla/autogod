import type { DefinedCapability } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import { defineTool, grantApproval, grantSuppliedArgs, type ToolDefinition } from '@omnis/shared'
import { which } from '@omnis/shared/platform'
import { z } from 'zod'
import {
  composeDownCapability,
  composePlanCapability,
  composeUpCapability,
  dockerBuildCapability,
  dockerExecCapability,
  dockerLogsCapability,
  dockerPruneCapability,
  dockerRmCapability,
  dockerRunCapability,
  dockerStopCapability,
} from './capabilities.js'
import {
  executeComposeDown,
  executeComposePlan,
  executeComposeUp,
  executeDockerBuild,
  executeDockerExec,
  executeDockerLogs,
  executeDockerPrune,
  executeDockerRm,
  executeDockerRun,
  executeDockerStop,
} from './execute.js'
import type { ToolCall } from './runner.js'

/**
 * T-025 (ADR-0011): the executable, the roots and the approval never come from the plan. The CLI is found by its fixed
 * name (a manifest override first, then PATH), the roots are the grant's, and the approval is the grant's tier and
 * triggers, where only a click or a key press covers tier 3.
 */
function dockerBin(): string {
  return process.env.OMNIS_DOCKER_BIN ?? which('docker') ?? 'docker'
}

function bind(
  capability: DefinedCapability<z.ZodType>,
  description: string,
  run: (input: unknown, call: ToolCall) => Promise<ToolResultBody>,
): ToolDefinition {
  const accepts = new Set(Object.keys((z.toJSONSchema(capability.args, { io: 'input' }) as { properties?: Record<string, unknown> }).properties ?? {}))
  return defineTool({
    id: capability.id,
    description,
    tier: capability.tier,
    rungs: capability.rungs,
    dry_run: capability.dry_run,
    idempotency_key: capability.idempotency_key ?? capability.id,
    tier_escalation: capability.tier_escalation,
    args: grantSuppliedArgs(
      {
        parse(input: unknown) {
          return capability.args.parse(input)
        },
        toJSONSchema() {
          return z.toJSONSchema(capability.args, { io: 'input' }) as Record<string, unknown>
        },
      },
      ['bin', 'roots', 'policy'],
    ),
    async run(args, ctx) {
      const policy = grantApproval(ctx.grant)
      // Only the supplied keys this tool's own schema has: a strict schema refuses the others.
      const supplied = {
        ...(args as Record<string, unknown>),
        ...(accepts.has('bin') ? { bin: dockerBin() } : {}),
        ...(accepts.has('roots') ? { roots: [...(ctx.grant?.roots ?? [])] } : {}),
        ...(accepts.has('policy') && policy ? { policy } : {}),
      }
      return run(supplied, { dryRun: ctx.dryRun, idempotencyKey: ctx.idempotencyKey, signal: ctx.signal })
    },
  })
}

export const dockerBuildTool = bind(
  dockerBuildCapability,
  'Build an image from a Dockerfile. dry_run returns the argv and does not call the CLI.',
  executeDockerBuild,
)
export const dockerRunTool = bind(
  dockerRunCapability,
  'Run a detached container. An interactive TTY is refused. dry_run returns the argv.',
  executeDockerRun,
)
export const dockerStopTool = bind(
  dockerStopCapability,
  'Stop a container. The undo handle starts it again. dry_run returns the argv.',
  executeDockerStop,
)
export const dockerRmTool = bind(
  dockerRmCapability,
  'Remove a container. Removing volumes is a prune and stays tier 3. dry_run returns the argv.',
  executeDockerRm,
)
export const dockerLogsTool = bind(
  dockerLogsCapability,
  'Read a bounded container log. Follow mode and the engine socket are unsupported.',
  executeDockerLogs,
)
export const dockerExecTool = bind(
  dockerExecCapability,
  'Run a non-interactive command in a container. An attached TTY is unsupported.',
  executeDockerExec,
)
export const dockerPruneTool = bind(
  dockerPruneCapability,
  'Prune unused Docker volumes or the system. Tier 3. dry_run previews and does not prune.',
  executeDockerPrune,
)
export const composePlanTool = bind(
  composePlanCapability,
  'Read a compose file and return service names, volume mappings, and env var names.',
  executeComposePlan,
)
export const composeUpTool = bind(
  composeUpCapability,
  'Start a compose project. dry_run returns the plan and argv and does not call the CLI.',
  executeComposeUp,
)
export const composeDownTool = bind(
  composeDownCapability,
  'Stop a compose project. --volumes is a prune and needs tier-3 confirmation.',
  executeComposeDown,
)

export const dockerTools: readonly ToolDefinition[] = [
  dockerBuildTool,
  dockerRunTool,
  dockerStopTool,
  dockerRmTool,
  dockerLogsTool,
  dockerExecTool,
  dockerPruneTool,
  composePlanTool,
  composeUpTool,
  composeDownTool,
]
