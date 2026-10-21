import { GatewayError, readAttachments, type Connector, type FetchLike, type SearchHit } from '@omnis/comms-gateway'
import { asArray, asRecord, asString, providerJson, unsupportedReact } from './http.js'
import { buildMime, newMessageId } from './mime.js'
import { BODY_CHARS, SNIPPET_CHARS, cap, decodeEntities, toPlainText } from './text.js'

export const GMAIL_SCOPES = ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/gmail.compose']

export interface GmailOptions {
  fetch?: FetchLike
  /** Overridden to a loopback fake in tests. */
  baseUrl?: string
}

function b64url(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64url')
}

interface Part {
  mimeType?: string
  body?: { data?: string }
  parts?: Part[]
}

function collect(part: Part, out: { text?: string; html?: string }): void {
  const data = part.body?.data
  if (data && part.mimeType === 'text/plain' && out.text === undefined) out.text = Buffer.from(data, 'base64url').toString('utf8')
  if (data && part.mimeType === 'text/html' && out.html === undefined) out.html = Buffer.from(data, 'base64url').toString('utf8')
  for (const child of part.parts ?? []) collect(child, out)
}

export function createGmailConnector(options: GmailOptions = {}): Connector {
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const base = `${options.baseUrl ?? 'https://gmail.googleapis.com'}/gmail/v1/users/me`

  const call = (ctx: Parameters<typeof providerJson>[1], path: string, init?: Parameters<typeof providerJson>[3]) =>
    providerJson(fetchImpl, ctx, `${base}${path}`, init)

  async function address(ctx: Parameters<typeof providerJson>[1]): Promise<string> {
    const email = asString(asRecord(await call(ctx, '/profile')).emailAddress)
    if (!email) throw new GatewayError('E_UNSUPPORTED', 'the mailbox address could not be read')
    return email
  }

  async function compose(
    request: Parameters<NonNullable<Connector['draft']>>[0],
    ctx: Parameters<typeof providerJson>[1],
    keepBcc: boolean,
  ): Promise<string> {
    const from = await address(ctx)
    return b64url(
      buildMime({
        from,
        to: request.recipients,
        cc: request.cc,
        bcc: request.bcc,
        keepBcc,
        subject: request.subject,
        body: request.body,
        messageId: newMessageId(ctx.clientId),
        attachments: readAttachments(request.attachments ?? []),
      }),
    )
  }

  async function labelNames(ctx: Parameters<typeof providerJson>[1]): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const item of asArray(asRecord(await call(ctx, '/labels')).labels)) {
      const l = asRecord(item)
      const id = asString(l.id)
      const name = asString(l.name)
      if (id && name) out.set(id, name)
    }
    return out
  }

  return {
    id: 'gmail',
    provider: 'gmail',
    contentSource: 'email',
    async send(request, ctx) {
      const raw = await compose(request, ctx, true)
      const out = asRecord(
        await call(ctx, '/messages/send', { method: 'POST', body: { raw, ...(request.thread_id ? { threadId: request.thread_id } : {}) } }),
      )
      const id = asString(out.id)
      if (!id) throw new GatewayError('E_UNSUPPORTED', 'the provider did not confirm the send')
      const thread = asString(out.threadId)
      return { message_id: id, ...(thread ? { thread_id: thread } : {}) }
    },
    async draft(request, ctx) {
      const raw = await compose(request, ctx, true)
      const id = asString(asRecord(await call(ctx, '/drafts', { method: 'POST', body: { message: { raw } } })).id)
      if (!id) throw new GatewayError('E_UNSUPPORTED', 'the provider did not confirm the draft')
      return { draft_id: id }
    },
    async deleteDraft(request, ctx) {
      await call(ctx, `/drafts/${encodeURIComponent(request.draft_id)}`, { method: 'DELETE', tolerate: [404] })
    },
    async findByClientId(req, ctx) {
      // The client-generated Message-ID was set on the raw message, so a search finds what a crashed attempt did.
      const q = encodeURIComponent(`rfc822msgid:${newMessageId(req.client_id).slice(1, -1)}`)
      const sent = asArray(asRecord(await call(ctx, `/messages?q=${q}&maxResults=1`)).messages)
      const first = asString(asRecord(sent[0]).id)
      if (first) return { id: first }
      const drafts = asArray(asRecord(await call(ctx, `/drafts?q=${q}&maxResults=1`)).drafts)
      const draft = asString(asRecord(drafts[0]).id)
      return draft ? { id: draft } : null
    },
    async search(request, ctx) {
      const list = asArray(
        asRecord(await call(ctx, `/messages?q=${encodeURIComponent(request.query)}&maxResults=${request.limit}`)).messages,
      )
      const hits: SearchHit[] = []
      for (const item of list.slice(0, request.limit)) {
        const id = asString(asRecord(item).id)
        if (!id) continue
        const msg = asRecord(await call(ctx, `/messages/${encodeURIComponent(id)}?format=full`))
        const payload = asRecord(msg.payload) as Part & { headers?: unknown }
        const header = (name: string): string | undefined => {
          for (const h of asArray(payload.headers)) {
            const r = asRecord(h)
            if (asString(r.name)?.toLowerCase() === name) return asString(r.value)
          }
          return undefined
        }
        const parts: { text?: string; html?: string } = {}
        collect(payload, parts)
        const hit: SearchHit = { id }
        const from = header('from')
        const subject = header('subject')
        const date = header('date')
        const thread = asString(msg.threadId)
        if (from) hit.from = from
        if (subject) hit.subject = cap(subject, 300)
        if (date) hit.date = date
        if (thread) hit.thread_id = thread
        hit.snippet = cap(decodeEntities(asString(msg.snippet) ?? ''), SNIPPET_CHARS)
        if (request.include_body) hit.body = cap(toPlainText(parts), BODY_CHARS)
        hits.push(hit)
      }
      return hits
    },
    async label(request, ctx) {
      const names = await labelNames(ctx)
      const byName = new Map([...names].map(([id, name]) => [name, id]))
      const id = encodeURIComponent(request.message_id)
      const current = asArray(asRecord(await call(ctx, `/messages/${id}?format=minimal`)).labelIds).map(String)
      const before = current.map((l) => names.get(l) ?? l)
      const resolve = async (name: string, create: boolean): Promise<string | undefined> => {
        const known = byName.get(name)
        if (known || !create) return known
        const made = asString(asRecord(await call(ctx, '/labels', { method: 'POST', body: { name } })).id)
        if (!made) throw new GatewayError('E_UNSUPPORTED', 'the provider did not create the label')
        byName.set(name, made)
        names.set(made, name)
        return made
      }
      const addLabelIds: string[] = []
      for (const name of request.add) addLabelIds.push((await resolve(name, true))!)
      const removeLabelIds: string[] = []
      for (const name of request.remove) {
        const rid = await resolve(name, false)
        if (rid) removeLabelIds.push(rid)
      }
      const out = asRecord(await call(ctx, `/messages/${id}/modify`, { method: 'POST', body: { addLabelIds, removeLabelIds } }))
      const after = asArray(out.labelIds).map((l) => names.get(String(l)) ?? String(l))
      return { before, after }
    },
    async react() {
      return unsupportedReact()
    },
    async status(_request, ctx) {
      await address(ctx)
      return { connected: true, scopes: GMAIL_SCOPES }
    },
  }
}
