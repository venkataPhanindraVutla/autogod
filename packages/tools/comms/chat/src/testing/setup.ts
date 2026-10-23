import {
  createConnectorRegistry,
  createGateway,
  createMemorySecureStore,
  createProviderRegistry,
  TokenManager,
  type Connector,
  type SendJournal,
  type ProviderInput,
} from '@omnis/comms-gateway'
import type { ToolDefinition } from '@omnis/shared'
import type { HttpOptions } from '../http.js'
import { startLoopback, type Handler, type Loopback } from './loopback.js'

export const NOW_MS = 1_700_000_000_000

export interface Rig {
  loop: Loopback
  sleeps: number[]
  connector: Connector
  tool(id: string): ToolDefinition
  undo(handle: string): Promise<{ ok: boolean }>
  /** Calls the connector directly with a resolved credential, as the gateway would. */
  ctx(): Promise<Parameters<NonNullable<Connector['findByClientId']>>[1]>
  /** Another gateway over the same connector and tokens, with a journal: models a daemon restart. */
  gatewayWith(journal: SendJournal): { tool(id: string): ToolDefinition }
  close(): Promise<void>
}

export async function rig(opts: {
  provider: ProviderInput
  token: string
  handler: Handler
  make(baseUrl: string, http: HttpOptions): Connector
  maxRetryWaitMs?: number
}): Promise<Rig> {
  const loop = await startLoopback(opts.handler)
  const sleeps: number[] = []
  const http: HttpOptions = {
    sleep: async (ms) => void sleeps.push(ms),
    maxRetryWaitMs: opts.maxRetryWaitMs ?? 30_000,
    now: () => NOW_MS,
  }
  const connector = opts.make(loop.baseUrl, http)
  const providers = createProviderRegistry([opts.provider])
  const tokens = new TokenManager({ store: createMemorySecureStore(), providers })
  const grant = { access_token: opts.token, token_type: 'bearer' }
  await tokens.saveGrant(opts.provider.id, 'work', opts.provider.token_path ? { [opts.provider.token_path]: grant } : grant)
  const build = (journal?: SendJournal) =>
    createGateway({
      connectors: createConnectorRegistry([connector]),
      tokens,
      recipientContext: () => ({ orgDomains: [], knownRecipients: [] }),
      now: () => NOW_MS,
      ...(journal ? { journal } : {}),
    })
  const gateway = build()
  return {
    loop,
    sleeps,
    connector,
    tool: (id) => gateway.tools.find((t) => t.id === id)!,
    undo: (handle) => gateway.undo(handle),
    ctx: async () => ({
      credentialRef: tokens.credentialRef(opts.provider.id, 'work'),
      resolve: (text) => tokens.resolve(text),
      idempotencyKey: undefined,
      signal: undefined,
    }),
    gatewayWith: (journal) => {
      const g = build(journal)
      return { tool: (id) => g.tools.find((t) => t.id === id)! }
    },
    close: () => loop.close(),
  }
}

/** A live call as the executor sends it after a tier-3 click that covers new external recipients. */
export const live = (key: string) => ({ dryRun: false, idempotencyKey: key, signal: undefined, grant: { tier: 3 as const, triggers: ['external_recipient' as const], method: 'click' as const, roots: [], org_domains: [], task_id: 'task-test', node_id: 'node-test' } })
export const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }
