import { htmlToText } from '../text.js'
import { parseMessage } from '../mime-parse.js'

export interface SeedMail {
  from: string
  subject: string
  html?: string
  text?: string
}

interface StoredMail {
  id: string
  threadId: string
  headers: Record<string, string>
  html?: string | undefined
  text?: string | undefined
  labels: Set<string>
  folder: 'inbox' | 'sent' | 'draft'
  raw?: string
}

export interface FakeGmail {
  fetch: (url: string, init?: RequestInit) => Promise<Response>
  seed(mail: SeedMail): { id: string; query: string }
  sentCount(): number
  draftCount(): number
  labelsOf(id: string): string[]
  /** Raw RFC 822 of every sent message, to assert headers. */
  sentRaw(): string[]
  /** Requests whose Authorization was refused. */
  unauthorized: number
}

const json = (status: number, body: unknown): Response =>
  new Response(body === null ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** In-process Gmail REST fake: no sockets, so tests never reach the network. */
export function createFakeGmail(options: { address?: string } = {}): FakeGmail {
  const address = options.address ?? 'me@corp.test'
  const mails = new Map<string, StoredMail>()
  const labels = new Map<string, string>([
    ['INBOX', 'INBOX'],
    ['UNREAD', 'UNREAD'],
  ])
  let counter = 0
  const state: FakeGmail = {
    unauthorized: 0,
    seed(mail) {
      const id = `g${++counter}`
      mails.set(id, {
        id,
        threadId: `t${counter}`,
        headers: { from: mail.from, subject: mail.subject, date: 'Tue, 20 Oct 2026 10:00:00 +0000' },
        html: mail.html,
        text: mail.text,
        labels: new Set(['INBOX']),
        folder: 'inbox',
      })
      return { id, query: mail.subject.split(' ')[0]!.toLowerCase() }
    },
    sentCount: () => [...mails.values()].filter((m) => m.folder === 'sent').length,
    draftCount: () => [...mails.values()].filter((m) => m.folder === 'draft').length,
    labelsOf: (id) => [...(mails.get(id)?.labels ?? [])].map((l) => labels.get(l) ?? l),
    sentRaw: () => [...mails.values()].filter((m) => m.folder === 'sent').map((m) => m.raw ?? ''),
    async fetch(url, init) {
      const auth = new Headers(init?.headers).get('authorization') ?? ''
      if (!/^Bearer fake-access-/.test(auth)) {
        state.unauthorized += 1
        return json(401, { error: 'unauthorized' })
      }
      const u = new URL(url)
      const path = u.pathname.replace('/gmail/v1/users/me', '')
      const method = init?.method ?? 'GET'
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
      const q = u.searchParams.get('q') ?? ''
      const store = (raw64: string, folder: 'sent' | 'draft'): StoredMail => {
        const raw = Buffer.from(raw64, 'base64url').toString('latin1')
        const parsed = parseMessage(raw)
        const id = `g${++counter}`
        const mail: StoredMail = {
          id,
          threadId: `t${counter}`,
          headers: Object.fromEntries(parsed.headers),
          text: parsed.text,
          labels: new Set(folder === 'sent' ? ['SENT'] : ['DRAFT']),
          folder,
          raw,
        }
        mails.set(id, mail)
        return mail
      }
      const byMessageId = (folder: string): StoredMail[] => {
        const wanted = q.replace('rfc822msgid:', '')
        return [...mails.values()].filter((m) => m.folder === folder && m.headers['message-id']?.includes(wanted))
      }

      if (path === '/profile') return json(200, { emailAddress: address })
      if (path === '/labels' && method === 'GET') return json(200, { labels: [...labels].map(([id, name]) => ({ id, name })) })
      if (path === '/labels' && method === 'POST') {
        const id = `Label_${++counter}`
        labels.set(id, String(body.name))
        return json(200, { id, name: body.name })
      }
      if (path === '/messages/send' && method === 'POST') {
        const m = store(String(body.raw), 'sent')
        return json(200, { id: m.id, threadId: m.threadId })
      }
      if (path === '/drafts' && method === 'POST') {
        const m = store(String((body.message as { raw: string }).raw), 'draft')
        return json(200, { id: m.id, message: { id: m.id } })
      }
      if (path === '/drafts' && method === 'GET') {
        return json(200, { drafts: byMessageId('draft').map((m) => ({ id: m.id })) })
      }
      const draft = /^\/drafts\/([^/]+)$/.exec(path)
      if (draft && method === 'DELETE') {
        mails.delete(draft[1]!)
        return new Response(null, { status: 204 })
      }
      if (path === '/messages' && method === 'GET') {
        const list = q.startsWith('rfc822msgid:')
          ? byMessageId('sent')
          : [...mails.values()].filter(
              (m) => m.folder === 'inbox' && `${m.headers.subject} ${m.text ?? ''} ${m.html ?? ''}`.toLowerCase().includes(q.toLowerCase()),
            )
        return json(200, { messages: list.map((m) => ({ id: m.id, threadId: m.threadId })) })
      }
      const modify = /^\/messages\/([^/]+)\/modify$/.exec(path)
      if (modify && method === 'POST') {
        const m = mails.get(modify[1]!)
        if (!m) return json(404, {})
        for (const l of (body.removeLabelIds as string[]) ?? []) m.labels.delete(l)
        for (const l of (body.addLabelIds as string[]) ?? []) m.labels.add(l)
        return json(200, { id: m.id, labelIds: [...m.labels] })
      }
      const one = /^\/messages\/([^/]+)$/.exec(path)
      if (one && method === 'GET') {
        const m = mails.get(one[1]!)
        if (!m) return json(404, {})
        const part = (mimeType: string, data: string) => ({ mimeType, body: { data: Buffer.from(data).toString('base64url') } })
        const parts = [...(m.text ? [part('text/plain', m.text)] : []), ...(m.html ? [part('text/html', m.html)] : [])]
        return json(200, {
          id: m.id,
          threadId: m.threadId,
          labelIds: [...m.labels],
          snippet: htmlToText(m.text ?? m.html ?? '').slice(0, 100),
          payload: {
            mimeType: 'multipart/alternative',
            headers: Object.entries(m.headers).map(([name, value]) => ({ name, value })),
            parts,
          },
        })
      }
      return json(404, {})
    },
  }
  return state
}
