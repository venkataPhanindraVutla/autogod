import { z } from 'zod'
import { createId, defineTool, type ToolContext, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import type { Connector, ConnectorContext, ConnectorRegistry } from './connector.js'
import { GatewayError } from './errors.js'
import { AccountSchema } from './providers.js'

export const AVAILABILITIES = ['auto', 'available', 'busy', 'dnd', 'away', 'offline'] as const

/**
 * What a chat service shows for the user. `expires_at` is epoch seconds so a
 * restore can keep the original expiry. `availability: null` means "do not
 * touch"; `auto` means "drop my override and let the service decide".
 */
export const PresenceStateSchema = z.object({
  status_text: z.string().max(100),
  status_emoji: z.string().max(64).default(''),
  expires_at: z.number().int().positive().nullable().default(null),
  availability: z.enum(AVAILABILITIES).nullable().default(null),
})
export const PresenceRequestSchema = PresenceStateSchema.extend({ account: AccountSchema })

export type PresenceState = z.infer<typeof PresenceStateSchema>
export type PresenceRequest = z.infer<typeof PresenceRequestSchema>

const ConnectorIdSchema = z.object({ connector: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/) })
const presenceArgs = ConnectorIdSchema.and(PresenceRequestSchema)
export const PRESENCE_UNDO_PREFIX = 'comms-presence-undo'

/** The gateway's own helpers, passed in so presence shares its idempotency and error handling. */
export interface PresenceDeps {
  connectors: ConnectorRegistry
  now: () => number
  connectorContext(connector: Connector, account: string, ctx: ToolContext): ConnectorContext
  mutation(id: string, connectorId: string, ctx: ToolContext, args: unknown, run: () => Promise<ToolResultBody>): Promise<ToolResultBody>
  guarded(id: string, dryRun: boolean, connectorId: string, body: () => Promise<ToolResultBody>): Promise<ToolResultBody>
  result(r: ToolResultBody): ToolResultBody
}

export interface PresenceCapability {
  tool: ToolDefinition
  handles(handle: string): boolean
  undo(handle: string, signal?: AbortSignal): Promise<ToolResultBody>
}

function needPresence(connector: Connector): Required<Pick<Connector, 'getPresence' | 'setPresence'>> {
  if (!connector.getPresence || !connector.setPresence) {
    throw new GatewayError('E_UNSUPPORTED', `connector ${connector.id} cannot set presence`)
  }
  return { getPresence: connector.getPresence.bind(connector), setPresence: connector.setPresence.bind(connector) }
}

/** Restoring a status whose expiry already passed would pin a stale status forever, so it becomes "cleared". */
function restorable(before: PresenceState, now: number): PresenceState {
  const expired = before.expires_at !== null && before.expires_at <= now / 1000
  return expired ? { status_text: '', status_emoji: '', expires_at: null, availability: before.availability } : before
}

export function createPresenceCapability(deps: PresenceDeps): PresenceCapability {
  const journal = new Map<string, { connector: string; account: string; restore: PresenceState }>()

  const tool = defineTool({
    id: 'comms.presence.set',
    description: 'Set the user status text, emoji, expiry and availability on a chat connector. Reversible.',
    tier: 1,
    rungs: ['T1'],
    dry_run: true,
    idempotency_key: 'comms.presence.set:caller-key',
    args: presenceArgs,
    async run(raw, ctx) {
      const { connector: connectorId, ...request } = presenceArgs.parse(raw)
      return deps.mutation('comms.presence.set', connectorId, ctx, raw, async () => {
        const connector = deps.connectors.get(connectorId)
        const io = needPresence(connector)
        const cctx = deps.connectorContext(connector, request.account, ctx)
        const before = await io.getPresence({ account: request.account }, cctx)
        const { account: _account, ...wanted } = request
        if (ctx.dryRun) {
          return deps.result({
            ok: true,
            dry_run: true,
            before,
            after: wanted,
            undo_handle: null,
            undo_unavailable_reason: 'preview only; nothing was changed',
          })
        }
        await io.setPresence(request, cctx)
        const after = await io.getPresence({ account: request.account }, cctx)
        // Availability is restored only if this call changed it; `auto` drops the override.
        const restore: PresenceState = restorable(
          { ...before, availability: request.availability === null ? null : (before.availability ?? 'auto') },
          deps.now(),
        )
        const handle = createId(PRESENCE_UNDO_PREFIX)
        journal.set(handle, { connector: connectorId, account: request.account, restore })
        return deps.result({ ok: true, dry_run: false, before, after, undo_handle: handle })
      })
    },
  })

  return {
    tool,
    handles: (handle) => handle.startsWith(PRESENCE_UNDO_PREFIX),
    async undo(handle, signal) {
      const entry = journal.get(handle)
      if (!entry) {
        return deps.result({
          ok: false,
          dry_run: false,
          before: null,
          after: null,
          undo_handle: null,
          undo_unavailable_reason: 'nothing was changed',
          error: { code: 'E_UNSUPPORTED', explanation: 'unknown or already-used undo handle' },
        })
      }
      return deps.guarded('comms.presence.undo', false, entry.connector, async () => {
        const connector = deps.connectors.get(entry.connector)
        const io = needPresence(connector)
        const cctx = deps.connectorContext(connector, entry.account, { dryRun: false, idempotencyKey: undefined, signal })
        await io.setPresence({ account: entry.account, ...entry.restore }, cctx)
        journal.delete(handle)
        return deps.result({
          ok: true,
          dry_run: false,
          before: null,
          after: { undone: handle },
          undo_handle: null,
          undo_unavailable_reason: 'this was the undo',
        })
      })
    },
  }
}
