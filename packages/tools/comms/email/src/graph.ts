import { GatewayError, readAttachments, type Connector, type DraftRequest, type FetchLike, type SearchHit } from '@omnis/comms-gateway'
import { asArray, asRecord, asString, providerJson, unsupportedReact } from './http.js'
import { checkAddress } from './mime.js'
import { BODY_CHARS, SNIPPET_CHARS, cap, htmlToText, tidy } from './text.js'

export const GRAPH_SCOPES = ['Mail.ReadWrite', 'Mail.Send']

/** Extended property that carries the client id; Graph cannot filter on custom internet headers. */
export const CLIENT_ID_PROPERTY = 'String {66f5a359-4659-4830-9070-00047ec6ac6e} Name omnis_client_id'

export interface GraphOptions {
  fetch?: FetchLike
  baseUrl?: string
}

type Ctx = Parameters<typeof providerJson>[1]

function recipients(list: readonly string[] | undefined): { emailAddress: { address: string } }[] {
  return (list ?? []).map((address) => ({ emailAddress: { address: checkAddress(address) } }))
}

export function createGraphMailConnector(options: GraphOptions = {}): Connector {
  const fetchImpl: FetchLike = options.fetch ?? ((url, init) => fetch(url, init))
  const base = options.baseUrl ?? 'https://graph.microsoft.com/v1.0'
  const call = (ctx: Ctx, path: string, init?: Parameters<typeof providerJson>[3]) => providerJson(fetchImpl, ctx, `${base}${path}`, init)

  function messageBody(request: DraftRequest, marker: string | undefined): Record<string, unknown> {
    return {
      subject: request.subject ?? '',
      body: { contentType: 'Text', content: request.body },
      toRecipients: recipients(request.recipients),
      ccRecipients: recipients(request.cc),
      bccRecipients: recipients(request.bcc),
      attachments: readAttachments(request.attachments ?? []).map((f) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: f.name,
        contentBytes: f.data.toString('base64'),
      })),
      ...(marker ? { singleValueExtendedProperties: [{ id: CLIENT_ID_PROPERTY, value: marker }] } : {}),
    }
  }

  async function createDraft(request: DraftRequest, ctx: Ctx, marker: string | undefined): Promise<string> {
    const id = asString(asRecord(await call(ctx, '/me/messages', { method: 'POST', body: messageBody(request, marker) })).id)
    if (!id) throw new GatewayError('E_UNSUPPORTED', 'the provider did not confirm the draft')
    return id
  }

  async function findIn(ctx: Ctx, folder: string, marker: string): Promise<string | null> {
    const filter = encodeURIComponent(`singleValueExtendedProperties/Any(ep: ep/id eq '${CLIENT_ID_PROPERTY}' and ep/value eq '${marker}')`)
    const list = asArray(asRecord(await call(ctx, `/me/mailFolders/${folder}/messages?$filter=${filter}&$select=id&$top=1`)).value)
    return asString(asRecord(list[0]).id) ?? null
  }

  return {
    id: 'graph_mail',
    provider: 'graph_mail',
    contentSource: 'email',
    async send(request, ctx) {
      // Create then send: sendMail cannot carry an identifier we can look up after a crash.
      const draftId = await createDraft(request, ctx, ctx.clientId)
      await call(ctx, `/me/messages/${encodeURIComponent(draftId)}/send`, { method: 'POST' })
      return { message_id: draftId }
    },
    async draft(request, ctx) {
      return { draft_id: await createDraft(request, ctx, ctx.clientId ? `d:${ctx.clientId}` : undefined) }
    },
    async deleteDraft(request, ctx) {
      await call(ctx, `/me/messages/${encodeURIComponent(request.draft_id)}`, { method: 'DELETE', tolerate: [404] })
    },
    async findByClientId(req, ctx) {
      // A message still in Drafts under the plain id was created by a send that never reached /send, so it is not "sent".
      const sent = await findIn(ctx, 'sentitems', req.client_id)
      if (sent) return { id: sent }
      const draft = await findIn(ctx, 'drafts', `d:${req.client_id}`)
      return draft ? { id: draft } : null
    },
    async search(request, ctx) {
      const search = encodeURIComponent(`"${request.query.replace(/"/g, ' ')}"`)
      const select = 'id,subject,from,receivedDateTime,bodyPreview,conversationId,body'
      const list = asArray(asRecord(await call(ctx, `/me/messages?$search=${search}&$top=${request.limit}&$select=${select}`)).value)
      return list.slice(0, request.limit).map((item): SearchHit => {
        const m = asRecord(item)
        const body = asRecord(m.body)
        const content = asString(body.content) ?? ''
        const html = (asString(body.contentType) ?? '').toLowerCase() === 'html'
        const hit: SearchHit = { id: String(m.id) }
        const from = asString(asRecord(asRecord(m.from).emailAddress).address)
        if (from) hit.from = from
        const subject = asString(m.subject)
        if (subject) hit.subject = cap(subject, 300)
        const date = asString(m.receivedDateTime)
        if (date) hit.date = date
        const thread = asString(m.conversationId)
        if (thread) hit.thread_id = thread
        hit.snippet = cap(tidy(asString(m.bodyPreview) ?? ''), SNIPPET_CHARS)
        if (request.include_body) hit.body = cap(html ? htmlToText(content) : tidy(content), BODY_CHARS)
        return hit
      })
    },
    async label(request, ctx) {
      const id = encodeURIComponent(request.message_id)
      const before = asArray(asRecord(await call(ctx, `/me/messages/${id}?$select=categories`)).categories).map(String)
      const after = [...new Set([...before.filter((c) => !request.remove.includes(c)), ...request.add])]
      await call(ctx, `/me/messages/${id}`, { method: 'PATCH', body: { categories: after } })
      return { before, after }
    },
    async react() {
      return unsupportedReact()
    },
    async status(_request, ctx) {
      await call(ctx, '/me?$select=mail')
      return { connected: true, scopes: GRAPH_SCOPES }
    },
  }
}
