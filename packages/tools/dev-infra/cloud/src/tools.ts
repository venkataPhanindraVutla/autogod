import type { DefinedCapability } from '@omnis/capability-spec'
import type { ToolResultBody } from '@omnis/shared'
import { defineTool, type ToolDefinition } from '@omnis/shared'
import { z } from 'zod'
import { cloudMutateCapability, cloudReadCapability } from './capabilities.js'
import { executeCloudMutate, executeCloudRead } from './execute.js'
import type { ToolCall } from './runner.js'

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
    args: {
      parse(input: unknown) {
        return capability.args.parse(input)
      },
      toJSONSchema() {
        return z.toJSONSchema(capability.args) as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      return run(args, { dryRun: ctx.dryRun, idempotencyKey: ctx.idempotencyKey, signal: ctx.signal })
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
