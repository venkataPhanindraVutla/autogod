import { ToolResultSchema, type ToolResult } from '@omnis/capability-spec'
import type { ToolCall, ToolInvoker } from '../executor/index.js'
import type { ToolRetriever } from '../retriever/index.js'
import type { Launcher } from './launcher.js'

/** What the filters need from a launcher. */
export type Availability = Pick<Launcher, 'isAvailable' | 'serverOf' | 'unavailableReason'>

/**
 * A capability of a down server must not be offered to the model: the
 * retriever's catalog is built once at start, so availability is applied on
 * the way out. Core tools pass through.
 */
export function withAvailability(retriever: ToolRetriever, availability: Availability): ToolRetriever {
  const up = (id: string) => availability.serverOf(id) === undefined || availability.isAvailable(id)
  return {
    index: (entries, options) => retriever.index(entries, options),
    async retrieve(query, options) {
      const turn = await retriever.retrieve(query, options)
      return { ...turn, tools: turn.tools.filter((tool) => tool.kind === 'core' || up(tool.id)) }
    },
    async searchTools(query, options) {
      return (await retriever.searchTools(query, options)).filter((hit) => up(hit.id))
    },
  }
}

function refusal(call: ToolCall, explanation: string): ToolResult {
  return ToolResultSchema.parse({
    ok: false,
    dry_run: call.dryRun,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'the call was not sent',
    error: { code: 'E_UNSUPPORTED', explanation },
  })
}

/**
 * The executor's invoke path: calls for a capability whose server is down are
 * refused with E_UNSUPPORTED before they reach `inner`. Everything else goes
 * to `inner`, or, when none is given, to the launcher's MCP connection.
 */
export function createLauncherInvoker(launcher: Launcher & Availability, inner?: ToolInvoker): ToolInvoker {
  return {
    async invoke(call) {
      const reason = launcher.unavailableReason(call.capabilityId)
      if (reason) return refusal(call, reason)
      if (inner) return inner.invoke(call)
      return launcher.callTool(call.capabilityId, call.args, {
        dryRun: call.dryRun,
        ...(call.idempotencyKey !== null ? { idempotencyKey: call.idempotencyKey } : {}),
        grant: call.grant,
      })
    },
    argKeys(capabilityId) {
      // The legacy bridge writes only what the tool's schema declares; a strict schema refuses the rest.
      const listed = launcher.contracts().find((item) => item.capability.id === capabilityId)
      const properties = (listed?.inputSchema as { properties?: unknown } | undefined)?.properties
      if (typeof properties !== 'object' || properties === null) return listed ? new Set<string>() : undefined
      return new Set(Object.keys(properties))
    },
  }
}
