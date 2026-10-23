import { z } from 'zod'
import { ToolResultSchema, type ErrorCode } from '@omnis/capability-spec'
import { defineTool, type ToolContext, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import type { ResolvedAttachment } from './attachments.js'
import { DraftRequestSchema, type Connector, type ConnectorContext } from './connector.js'
import { GatewayError } from './errors.js'
import { newExternalRecipients } from './recipients.js'
import type { GatewayDeps } from './capabilities.js'

/** Provider ids only: message id, draft id, applied flag. Never content. */
export type Outcome = Record<string, unknown>

/** How a mutation is wrapped by the durable send journal. */
export interface JournalPlan {
  account: string
  execute(clientId: string): Promise<Outcome>
  /** Looks for what a crashed attempt already did; null means nothing was sent. */
  reconcile?(clientId: string): Promise<Outcome | null>
  /** The connector cannot reconcile, so a retry after a possible send is refused rather than risked. */
  reconcileRequired?: boolean
  /** The connector's lookup is not authoritative: a miss must not trigger an automatic retry. */
  requireConfirmation?: boolean
  /** The call's grant carries the `resend` trigger: the harness re-confirmed a send left pending (ADR-0011). */
  resend?: boolean
  build(outcome: Outcome): ToolResultBody
}

/** The gateway's own helpers, handed to capability files that live beside `capabilities.ts`. */
export interface GatewayHelpers {
  deps: GatewayDeps
  result(r: z.input<typeof ToolResultSchema>): ToolResultBody
  failure(dryRun: boolean, code: ErrorCode, explanation: string): ToolResultBody
  connectorContext(connector: Connector, account: string, ctx: ToolContext): ConnectorContext
  mutation(
    id: string,
    connectorId: string,
    ctx: ToolContext,
    args: unknown,
    run: () => Promise<ToolResultBody>,
    plan?: JournalPlan,
  ): Promise<ToolResultBody>
  attachmentsFor(paths: readonly string[] | undefined): ResolvedAttachment[]
  registerUndo(connector: string, run: (signal: AbortSignal | undefined) => Promise<void>): string
}

const draftArgs = z.object({ connector: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/) }).and(DraftRequestSchema)

/**
 * `comms.message.draft`: saves a draft in the account without sending.
 * Tier 1 because nothing leaves the mailbox; undo deletes the draft.
 */
export function createDraftTool(h: GatewayHelpers): ToolDefinition {
  return defineTool({
    id: 'comms.message.draft',
    description: 'Save a draft message in the account without sending it. Undo deletes the draft.',
    tier: 1,
    rungs: ['T1'],
    dry_run: true,
    idempotency_key: 'comms.message.draft:caller-key',
    args: draftArgs,
    async run(raw, ctx) {
      const { connector: connectorId, ...request } = draftArgs.parse(raw)
      const external = newExternalRecipients(
        [...request.recipients, ...(request.cc ?? []), ...(request.bcc ?? [])],
        h.deps.recipientContext(),
      )
      let known: Connector | null = null
      try {
        known = h.deps.connectors.get(connectorId)
      } catch {
        known = null
      }
      const build = (outcome: Outcome): ToolResultBody => {
        const draftId = String(outcome.draft_id)
        const handle = h.registerUndo(connectorId, async (signal) => {
          const c = h.deps.connectors.get(connectorId)
          await c.deleteDraft!(
            { account: request.account, draft_id: draftId },
            h.connectorContext(c, request.account, { dryRun: false, idempotencyKey: undefined, signal }),
          )
        })
        return h.result({
          ok: true,
          dry_run: false,
          before: null,
          after: { draft_id: draftId, recipients: request.recipients, new_external_recipients: external, subject: request.subject ?? null },
          undo_handle: handle,
        })
      }
      const plan: JournalPlan | undefined =
        known === null || !known.draft || !known.deleteDraft
          ? undefined
          : {
              account: request.account,
              execute: async (clientId) => {
                const c = known!
                const files = h.attachmentsFor(request.attachments)
                const out = await c.draft!({ ...request, attachments: files.map((f) => f.path) }, { ...h.connectorContext(c, request.account, ctx), clientId })
                return { draft_id: out.draft_id }
              },
              ...(known.findByClientId
                ? {
                    reconcile: async (clientId: string) => {
                      const c = known!
                      const found = await c.findByClientId!({ account: request.account, client_id: clientId }, { ...h.connectorContext(c, request.account, ctx), clientId })
                      return found ? { draft_id: found.id } : null
                    },
                  }
                : { reconcileRequired: true }),
              build,
            }
      return h.mutation(
        'comms.message.draft',
        connectorId,
        ctx,
        raw,
        async () => {
          const connector = h.deps.connectors.get(connectorId)
          if (!connector.draft || !connector.deleteDraft) {
            throw new GatewayError('E_UNSUPPORTED', 'this connector does not support drafts')
          }
          const files = h.attachmentsFor(request.attachments)
          if (ctx.dryRun) {
            return h.result({
              ok: true,
              dry_run: true,
              before: null,
              after: {
                recipients: request.recipients,
                cc: request.cc ?? [],
                bcc: request.bcc ?? [],
                new_external_recipients: external,
                subject: request.subject ?? null,
                attachments: files.map((f) => ({ name: f.name, size: f.size })),
              },
              undo_handle: null,
              undo_unavailable_reason: 'preview only; nothing was saved',
            })
          }
          const out = await connector.draft(
            { ...request, attachments: files.map((f) => f.path) },
            h.connectorContext(connector, request.account, ctx),
          )
          return build({ draft_id: out.draft_id })
        },
        plan,
      )
    },
  })
}
