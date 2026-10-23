import type { DefinedCapability } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import { defineTool, grantApproval, grantSuppliedArgs, type ToolDefinition } from '@omnis/shared'
import { which } from '@omnis/shared/platform'
import { z } from 'zod'
import { cloudMutateCapability, cloudReadCapability } from './capabilities.js'
import { executeCloudMutate, executeCloudRead } from './execute.js'
import type { ToolCall } from './runner.js'

/**
 * T-025 (ADR-0011): the provider CLI is found by its fixed name (a manifest override such as OMNIS_AWS_BIN first,
 * then PATH), never taken from the plan; the approval is the grant's, where only a click or a key press covers tier 3.
 */
function cliFor(provider: unknown): string | undefined {
  if (provider !== 'aws' && provider !== 'gcloud' && provider !== 'az') return undefined
  return process.env[`OMNIS_${provider.toUpperCase()}_BIN`] ?? which(provider) ?? provider
}

function bind(
  capability: DefinedCapability<z.ZodType>,
  description: string,
  run: (input: unknown, call: ToolCall) => Promise<ToolResultBody>,
): ToolDefinition {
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
      ['bin', 'policy'],
    ),
    async run(args, ctx) {
      const record = args as Record<string, unknown>
      const bin = cliFor(record.provider)
      const policy = grantApproval(ctx.grant)
      const supplied = { ...record, ...(bin ? { bin } : {}), ...(policy ? { policy } : {}) }
      return run(supplied, { dryRun: ctx.dryRun, idempotencyKey: ctx.idempotencyKey, signal: ctx.signal })
    },
  })
}

export const cloudReadTool = bind(
  cloudReadCapability,
  'Call aws, gcloud, or az for a read-only operation. The profile defaults to readonly. A prod profile is tier 3.',
  executeCloudRead,
)

export const cloudMutateTool = bind(
  cloudMutateCapability,
  'Call aws, gcloud, or az for a mutation. Tier 3. dry_run returns the resource preview and does not call the CLI.',
  executeCloudMutate,
)

export const cloudTools: readonly ToolDefinition[] = [cloudReadTool, cloudMutateTool]
