import { defineTool, z, type Logger, type ToolDefinition } from './deps.js'
import { executeSearch } from './execute.js'
import { createCliHost, createProcessRunner, type SearchHost } from './host.js'
import { createHelperCall, currentPlatform, helperBinary } from '../../../shared/src/platform/index.js'
import { FilesSearchArgsSchema, filesSearchCapability, type FilesSearchArgs } from './schema.js'

/** Windows lists through the native helper (Windows Search) when one is configured. */
function defaultHost(): SearchHost {
  const os = currentPlatform().os
  const binary = os === 'win32' ? helperBinary() : undefined
  return createCliHost(createProcessRunner(), os, binary ? createHelperCall(binary) : undefined)
}

export function createFilesSearch(
  host: SearchHost = defaultHost(),
  logger?: Logger,
): ToolDefinition {
  return defineTool({
    id: filesSearchCapability.id,
    description:
      'Search a directory with Spotlight metadata filters (macOS) plocate, locate and fd (Linux), or Everything, Windows Search and ripgrep (Windows), plus ripgrep or ripgrep-all content search. Read-only.',
    tier: filesSearchCapability.tier,
    rungs: filesSearchCapability.rungs,
    dry_run: filesSearchCapability.dry_run,
    idempotency_key: filesSearchCapability.idempotency_key ?? 'files.search.query:declared',
    tier_escalation: filesSearchCapability.tier_escalation,
    args: {
      parse(input: unknown): FilesSearchArgs {
        return FilesSearchArgsSchema.parse(input)
      },
      toJSONSchema(): Record<string, unknown> {
        return z.toJSONSchema(FilesSearchArgsSchema) as Record<string, unknown>
      },
    },
    async run(args, ctx) {
      return executeSearch(args as FilesSearchArgs, ctx, host, logger)
    },
  })
}

export const filesSearch = createFilesSearch()
