import { z } from 'zod'
import { GatewayError } from './errors.js'
import type { PresenceRequest, PresenceState } from './presence.js'
import { AccountSchema } from './providers.js'

export type Account = z.infer<typeof AccountSchema>

const Label = z.string().min(1).max(128)

export const SendRequestSchema = z.object({
  account: AccountSchema,
  recipients: z.array(z.string().min(1).max(320)).min(1).max(100),
  subject: z.string().max(998).optional(),
  body: z.string().min(1).max(200_000),
  thread_id: z.string().min(1).max(256).optional(),
  /** Set by the send journal so a connector can tag the message and `findByClientId` can find it after a crash. */
  client_id: z.string().min(1).max(128).optional(),
})
export const SearchRequestSchema = z.object({
  account: AccountSchema,
  query: z.string().min(1).max(1000),
  limit: z.number().int().min(1).max(100).default(20),
})
export const LabelRequestSchema = z
  .object({
    account: AccountSchema,
    message_id: z.string().min(1).max(256),
    add: z.array(Label).max(50).default([]),
    remove: z.array(Label).max(50).default([]),
  })
  .refine((r) => r.add.length + r.remove.length > 0, 'nothing to change')
export const ReactRequestSchema = z.object({
  account: AccountSchema,
  message_id: z.string().min(1).max(256),
  reaction: z.string().min(1).max(64),
  remove: z.boolean().default(false),
})
export const StatusRequestSchema = z.object({ account: AccountSchema })

export type SendRequest = z.infer<typeof SendRequestSchema>
export type SearchRequest = z.infer<typeof SearchRequestSchema>
export type LabelRequest = z.infer<typeof LabelRequestSchema>
export type ReactRequest = z.infer<typeof ReactRequestSchema>
export type StatusRequest = z.infer<typeof StatusRequestSchema>

export interface SearchHit {
  id: string
  from?: string
  snippet?: string
  thread_id?: string
}
/** A recipient after a read-only lookup, shown on the confirm sheet. */
export interface ResolvedTarget {
  /** The recipient string as given. */
  input: string
  id: string
  display_name: string
  workspace: string
  /** Slack Connect channel, guest, or another tenant: raises send to tier 3. */
  external: boolean
}
export interface ConnectorStatus {
  connected: boolean
  scopes: string[]
  detail?: string
}

/**
 * Passed to every connector call. `resolve` swaps `{{cred:...}}` for a fresh
 * access token at the last moment, so a connector writes
 * `resolve('Bearer ' + ref)` into a header and never stores the token.
 */
export interface ConnectorContext {
  /** `{{cred:provider-account}}` for the account; the only token form connectors may keep. */
  credentialRef: string
  resolve(text: string): Promise<string>
  idempotencyKey: string | undefined
  signal: AbortSignal | undefined
}

/**
 * What T-211 (email), T-212 (chat) and T-213 (meetings) implement. Message
 * content returned by search is untrusted and the gateway marks it so.
 * A connector that cannot do an operation throws
 * `new GatewayError('E_UNSUPPORTED', reason)`; it never fakes success.
 */
export interface Connector {
  readonly id: string
  /** Provider id in the provider registry. */
  readonly provider: string
  send(request: SendRequest, ctx: ConnectorContext): Promise<{ message_id: string; thread_id?: string }>
  search(request: SearchRequest, ctx: ConnectorContext): Promise<SearchHit[]>
  /** Returns the labels on the message after the change, and before it. */
  label(request: LabelRequest, ctx: ConnectorContext): Promise<{ before: string[]; after: string[] }>
  react(request: ReactRequest, ctx: ConnectorContext): Promise<{ applied: boolean }>
  status(request: StatusRequest, ctx: ConnectorContext): Promise<ConnectorStatus>
  /** Origin tag for search results (`untrusted.source`). Absent means the gateway default. */
  readonly untrustedSource?: 'email' | 'chat' | 'web_page' | 'document' | 'tool_output'
  /** Read-only lookup of recipients (names to ids, display name, workspace, external flag). */
  resolveTargets?(request: { account: Account; recipients: string[] }, ctx: ConnectorContext): Promise<ResolvedTarget[]>
  /** Finds a message this connector sent earlier with the given client id, or null. */
  findByClientId?(req: { account: Account; client_id: string }, ctx: ConnectorContext): Promise<{ id: string } | null>
  /** Current user status, read before a change so it can be restored. */
  getPresence?(request: { account: Account }, ctx: ConnectorContext): Promise<PresenceState>
  setPresence?(request: PresenceRequest, ctx: ConnectorContext): Promise<void>
}

export interface ConnectorRegistry {
  register(connector: Connector): void
  get(id: string): Connector
  list(): string[]
}

export function createConnectorRegistry(initial: readonly Connector[] = []): ConnectorRegistry {
  const connectors = new Map<string, Connector>()
  const registry: ConnectorRegistry = {
    register(connector) {
      if (connectors.has(connector.id)) {
        throw new GatewayError('E_UNSUPPORTED', `connector ${connector.id} is already registered`)
      }
      connectors.set(connector.id, connector)
    },
    get(id) {
      const connector = connectors.get(id)
      if (!connector) throw new GatewayError('E_UNSUPPORTED', `unknown connector ${id}`)
      return connector
    },
    list: () => [...connectors.keys()],
  }
  for (const connector of initial) registry.register(connector)
  return registry
}
