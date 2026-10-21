import { GatewayError, readAttachments, type Connector, type DraftRequest, type SearchHit } from '@omnis/comms-gateway'
import { buildMime, newMessageId } from './mime.js'
import { decodeHeader, parseMessage } from './mime-parse.js'
import { BODY_CHARS, SNIPPET_CHARS, cap, tidy, toPlainText } from './text.js'
import type { ImapAccountConfig, ImapPort, SmtpPort } from './imap-ports.js'

export interface ImapSmtpOptions {
  /** Per-account server settings from app configuration. Never from message content. */
  configFor(account: string): ImapAccountConfig
  openImap(config: ImapAccountConfig, password: string): Promise<ImapPort>
  openSmtp(config: ImapAccountConfig, password: string): SmtpPort
}

/** IMAP keywords: friendly names map to system flags. */
const SYSTEM_FLAGS: Record<string, string> = { seen: '\\Seen', flagged: '\\Flagged', answered: '\\Answered', draft: '\\Draft' }
const SYSTEM_NAMES = new Map(Object.entries(SYSTEM_FLAGS).map(([name, flag]) => [flag, name]))
const toFlag = (label: string): string => SYSTEM_FLAGS[label.toLowerCase()] ?? label.replace(/[^A-Za-z0-9_.-]/g, '_')
const toLabel = (flag: string): string => SYSTEM_NAMES.get(flag) ?? flag

function encodeId(mailbox: string, uid: number): string {
  return `${encodeURIComponent(mailbox)}:${uid}`
}
function decodeId(id: string): { mailbox: string; uid: number } {
  const cut = id.lastIndexOf(':')
  const uid = Number(id.slice(cut + 1))
  if (cut < 1 || !Number.isInteger(uid)) throw new GatewayError('E_UNSUPPORTED', 'the message id is not an IMAP id')
  return { mailbox: decodeURIComponent(id.slice(0, cut)), uid }
}

export function createImapSmtpConnector(options: ImapSmtpOptions): Connector {
  async function withImap<T>(account: string, ctx: Parameters<Connector['status']>[1], fn: (port: ImapPort, config: ImapAccountConfig) => Promise<T>): Promise<T> {
    const config = options.configFor(account)
    // The password exists only for this call: `{{cred:imap-<account>}}` becomes it here.
    const password = await ctx.resolve(ctx.credentialRef)
    const port = await options.openImap(config, password)
    try {
      return await fn(port, config)
    } finally {
      await port.close()
    }
  }

  function mime(request: DraftRequest, config: ImapAccountConfig, ctx: { clientId?: string | undefined }, keepBcc: boolean): string {
    return buildMime({
      from: config.address,
      to: request.recipients,
      cc: request.cc,
      bcc: request.bcc,
      keepBcc,
      subject: request.subject,
      body: request.body,
      messageId: newMessageId(ctx.clientId),
      attachments: readAttachments(request.attachments ?? []),
    })
  }

  return {
    id: 'imap_smtp',
    provider: 'imap',
    contentSource: 'email',
    lookupAuthoritative: false,
    async send(request, ctx) {
      const config = options.configFor(request.account)
      const password = await ctx.resolve(ctx.credentialRef)
      const raw = mime(request, config, ctx, false)
      const recipients = [...request.recipients, ...(request.cc ?? []), ...(request.bcc ?? [])]
      await options.openSmtp(config, password).send({ from: config.address, recipients, raw })
      // Many servers do not file SMTP mail in Sent; the copy is also what `findByClientId` reconciles against.
      // After SMTP accepted, a failed Sent copy must not fail the send: that would invite a second one.
      const id = await withImap(request.account, ctx, async (port) => {
        const out = await port.append(config.sent_mailbox, raw, ['\\Seen'])
        return encodeId(config.sent_mailbox, out.uid)
      }).catch(() => `smtp:${ctx.clientId ?? 'accepted'}`)
      return { message_id: id }
    },
    async draft(request, ctx) {
      const config = options.configFor(request.account)
      const raw = mime(request, config, ctx, true)
      const id = await withImap(request.account, ctx, async (port) => {
        const out = await port.append(config.drafts_mailbox, raw, ['\\Draft', '\\Seen'])
        return encodeId(config.drafts_mailbox, out.uid)
      })
      return { draft_id: id }
    },
    async deleteDraft(request, ctx) {
      const target = decodeId(request.draft_id)
      await withImap(request.account, ctx, (port) => port.remove(target.mailbox, target.uid))
    },
    async findByClientId(req, ctx) {
      const messageId = newMessageId(req.client_id)
      return withImap(req.account, ctx, async (port, config) => {
        const sent = await port.findByMessageId(config.sent_mailbox, messageId)
        if (sent) return { id: encodeId(config.sent_mailbox, sent.uid) }
        const draft = await port.findByMessageId(config.drafts_mailbox, messageId)
        return draft ? { id: encodeId(config.drafts_mailbox, draft.uid) } : null
      })
    },
    async search(request, ctx) {
      return withImap(request.account, ctx, async (port, config) => {
        const found = await port.search(config.inbox_mailbox, request.query, request.limit)
        return found.slice(0, request.limit).map((m): SearchHit => {
          const parsed = parseMessage(m.source)
          const text = toPlainText(parsed)
          const hit: SearchHit = { id: encodeId(config.inbox_mailbox, m.uid), snippet: cap(tidy(text).replace(/\s+/g, ' '), SNIPPET_CHARS) }
          const from = parsed.headers.get('from')
          const subject = parsed.headers.get('subject')
          const date = parsed.headers.get('date')
          const thread = (parsed.headers.get('references') ?? '').split(/\s+/)[0] || parsed.headers.get('message-id')
          if (from) hit.from = decodeHeader(from)
          if (subject) hit.subject = cap(decodeHeader(subject), 300)
          if (date) hit.date = date
          if (thread) hit.thread_id = thread
          if (request.include_body) hit.body = cap(text, BODY_CHARS)
          return hit
        })
      })
    },
    async label(request, ctx) {
      const target = decodeId(request.message_id)
      return withImap(request.account, ctx, async (port) => {
        const before = (await port.getFlags(target.mailbox, target.uid)).map(toLabel)
        await port.setFlags(target.mailbox, target.uid, request.add.map(toFlag), request.remove.map(toFlag))
        const after = (await port.getFlags(target.mailbox, target.uid)).map(toLabel)
        return { before, after }
      })
    },
    async react() {
      throw new GatewayError('E_UNSUPPORTED', 'email has no reactions')
    },
    async status(request, ctx) {
      await withImap(request.account, ctx, (port) => port.noop())
      return { connected: true, scopes: ['imap', 'smtp'] }
    },
  }
}
