import { htmlToText } from '../text.js'
import { CLIENT_ID_PROPERTY } from '../graph.js'
import type { SeedMail } from './fake-gmail.js'

interface GraphMail {
  id: string
  folder: 'inbox' | 'drafts' | 'sentitems'
  subject: string
  from: string
  contentType: 'html' | 'text'
  content: string
  categories: string[]
  conversationId: string
  marker?: string | undefined
  toRecipients: string[]
  attachmentCount: number
}

export interface FakeGraph {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  seed(mail: SeedMail): { id: string; query: string }
  sentCount(): number
  draftCount(): number
  labelsOf(id: string): string[]
  unauthorized: number
}

const json = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** In-process Microsoft Graph mail fake. */
export function createFakeGraph(): FakeGraph {
  const mails = new Map<string, GraphMail>()
  let counter = 0
  const state: FakeGraph = {
    unauthorized: 0,
    seed(mail) {
      const id = `AAMk${++counter}`
      mails.set(id, {
        id,
        folder: 'inbox',
        subject: mail.subject,
        from: mail.from,
        contentType: mail.html ? 'html' : 'text',
        content: mail.html ?? mail.text ?? '',
        categories: [],
        conversationId: `conv${counter}`,
        toRecipients: [],
        attachmentCount: 0,
      })
      return { id, query: mail.subject.split(' ')[0]!.toLowerCase() }
    },
    sentCount: () => [...mails.values()].filter((m) => m.folder === 'sentitems').length,
    draftCount: () => [...mails.values()].filter((m) => m.folder === 'drafts').length,
    labelsOf: (id) => mails.get(id)?.categories ?? [],
    async fetch(url, init) {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (!/^Bearer fake-access-/.test(auth)) {
        state.unauthorized += 1
        return json(401, { error: { code: 'InvalidAuthenticationToken' } })
      }
      const u = new URL(url)
      const path = u.pathname.replace('/v1.0', '')
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}

      if (path === '/me') return json(200, { mail: 'me@corp.test' })
      if (path === '/me/messages' && method === 'POST') {
        const id = `AAMk${++counter}`
        const props = (body.singleValueExtendedProperties as { id: string; value: string }[] | undefined) ?? []
        mails.set(id, {
          id,
          folder: 'drafts',
          subject: String(body.subject ?? ''),
          from: 'me@corp.test',
          contentType: 'text',
          content: String((body.body as { content?: string } | undefined)?.content ?? ''),
          categories: [],
          conversationId: `conv${counter}`,
          marker: props.find((p) => p.id === CLIENT_ID_PROPERTY)?.value,
          toRecipients: [],
          attachmentCount: ((body.attachments as unknown[] | undefined) ?? []).length,
        })
        return json(201, { id })
      }
      const send = /^\/me\/messages\/([^/]+)\/send$/.exec(path)
      if (send && method === 'POST') {
        const m = mails.get(send[1]!)
        if (!m) return json(404, {})
        m.folder = 'sentitems'
        return new Response(null, { status: 202 })
      }
      const folder = /^\/me\/mailFolders\/([^/]+)\/messages$/.exec(path)
      if (folder) {
        const wanted = /ep\/value eq '([^']+)'/.exec(u.searchParams.get('$filter') ?? '')?.[1]
        const list = [...mails.values()].filter((m) => m.folder === folder[1] && m.marker !== undefined && m.marker === wanted)
        return json(200, { value: list.map((m) => ({ id: m.id })) })
      }
      if (path === '/me/messages' && method === 'GET') {
        const q = (u.searchParams.get('$search') ?? '').replace(/"/g, '').toLowerCase()
        const list = [...mails.values()].filter((m) => m.folder === 'inbox' && `${m.subject} ${m.content}`.toLowerCase().includes(q))
        return json(200, {
          value: list.map((m) => ({
            id: m.id,
            subject: m.subject,
            from: { emailAddress: { address: m.from } },
            receivedDateTime: '2026-10-20T10:00:00Z',
            bodyPreview: htmlToText(m.content).slice(0, 120),
            conversationId: m.conversationId,
            body: { contentType: m.contentType, content: m.content },
          })),
        })
      }
      const one = /^\/me\/messages\/([^/]+)$/.exec(path)
      if (one) {
        const m = mails.get(one[1]!)
        if (!m) return json(404, {})
        if (method === 'DELETE') {
          mails.delete(m.id)
          return new Response(null, { status: 204 })
        }
        if (method === 'PATCH') {
          m.categories = (body.categories as string[]) ?? m.categories
          return json(200, { id: m.id })
        }
        return json(200, { id: m.id, categories: m.categories })
      }
      return json(404, {})
    },
  }
  return state
}
