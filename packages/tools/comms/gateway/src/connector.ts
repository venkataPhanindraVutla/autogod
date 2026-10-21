import { z } from 'zod'
import { GatewayError } from './errors.js'
import type { PresenceRequest, PresenceState } from './presence.js'
import { AccountSchema } from './providers.js'

export type Account = z.infer<typeof AccountSchema>

const Label = z.string().min(1).max(128)

export const SendRequestSchema = z.object({
  account: AccountSchema,
  recipients: z.array(z.string().min(1).max(320)).min(1).max(100),
  /** Cc and Bcc are optional so connectors that predate them keep compiling. */
  cc: z.array(z.string().min(1).max(320)).max(100).optional(),
  bcc: z.array(z.string().min(1).max(320)).max(100).optional(),
  subject: z.string().max(998).optional(),
  body: z.string().min(1).max(200_000),
  thread_id: z.string().min(1).max(256).optional(),
  /** Paths under granted roots; the gateway validates them and hands connectors real paths. */
  attachments: z.array(z.string().min(1).max(4096)).max(20).optional(),
})
/** Same shape as a send; nothing leaves the account. */
export const DraftRequestSchema = SendRequestSchema.extend({
  recipients: z.array(z.string().min(1).max(320)).max(100).default([]),
  body: z.string().max(200_000).default(''),
})
export const SearchRequestSchema = z.object({
  account: AccountSchema,
  query: z.string().min(1).max(1000),
  limit: z.number().int().min(1).max(100).default(20),
  /** Adds a plain-text, length-capped body to each hit. Off by default to keep results small. */
  include_body: z.boolean().optional(),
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
export type DraftRequest = z.infer<typeof DraftRequestSchema>
export type SearchRequest = z.infer<typeof SearchRequestSchema>
export type LabelRequest = z.infer<typeof LabelRequestSchema>
export type ReactRequest = z.infer<typeof ReactRequestSchema>
export type StatusRequest = z.infer<typeof StatusRequestSchema>

export interface SearchHit {
  id: string
  from?: string
  snippet?: string
  thread_id?: string
  subject?: string
  date?: string
  /** Plain text, capped. Present only when the request asked for bodies. */
  body?: string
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
  /** Set on journaled sends and drafts: the connector stamps it on the provider message so `findByClientId` can find it. */
  clientId?: string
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
  /** Read-only lookup of recipients (names to ids, display name, workspace, external flag). */
  resolveTargets?(request: { account: Account; recipients: string[] }, ctx: ConnectorContext): Promise<ResolvedTarget[]>
  /** Current user status, read before a change so it can be restored. */
  getPresence?(request: { account: Account }, ctx: ConnectorContext): Promise<PresenceState>
  setPresence?(request: PresenceRequest, ctx: ConnectorContext): Promise<void>
  /**
   * False when a `findByClientId` miss cannot prove the message was not sent (IMAP/SMTP without a
   * server-filed Sent copy). The journal then refuses an automatic retry. Default true.
   */
  readonly lookupAuthoritative?: boolean
  /** Kind of content search returns, for the result's `untrusted` tag. Defaults to `tool_output`. */
  readonly contentSource?: 'email' | 'chat' | 'web_page' | 'document' | 'tool_output'
  /** Saves a draft without sending. A connector without drafts omits it. */
  draft?(request: DraftRequest, ctx: ConnectorContext): Promise<{ draft_id: string }>
  deleteDraft?(request: { account: string; draft_id: string }, ctx: ConnectorContext): Promise<void>
  /**
   * Looks up a message this connector sent (or drafted) with `ctx.clientId`.
   * The send journal calls it to reconcile a pending entry before any retry.
   */
  findByClientId?(req: { account: Account; client_id: string }, ctx: ConnectorContext): Promise<{ id: string } | null>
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
