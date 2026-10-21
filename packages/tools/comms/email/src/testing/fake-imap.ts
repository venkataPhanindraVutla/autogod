import { decodeHeader, parseMessage } from '../mime-parse.js'
import type { ImapAccountConfig, ImapPort, SmtpPort } from '../imap-ports.js'
import type { SeedMail } from './fake-gmail.js'

export const FAKE_IMAP_CONFIG: ImapAccountConfig = {
  address: 'me@corp.test',
  imap: { host: '127.0.0.1', port: 1143, secure: false, user: 'me' },
  smtp: { host: '127.0.0.1', port: 1025, secure: false, user: 'me' },
  inbox_mailbox: 'INBOX',
  sent_mailbox: 'Sent',
  drafts_mailbox: 'Drafts',
}

interface Stored {
  uid: number
  source: string
  flags: Set<string>
}

export interface FakeImap {
  openImap(config: ImapAccountConfig, password: string): Promise<ImapPort>
  openSmtp(config: ImapAccountConfig, password: string): SmtpPort
  seed(mail: SeedMail): { id: string; query: string }
  /** SMTP deliveries, which is what "sent" means for this connector. */
  deliveries: { from: string; recipients: string[]; raw: string }[]
  /** Set to make the Sent-copy APPEND fail after SMTP accepted. */
  failAppendToSent: boolean
  sentCount(): number
  draftCount(): number
  labelsOf(id: string): string[]
  wrongPasswords: number
}

/** In-memory IMAP mailboxes and SMTP sink. The expected password proves `{{cred:...}}` was injected. */
export function createFakeImap(expectedPassword: string): FakeImap {
  const boxes = new Map<string, Stored[]>()
  let uid = 0
  const box = (name: string): Stored[] => {
    if (!boxes.has(name)) boxes.set(name, [])
    return boxes.get(name)!
  }
  const state: FakeImap = {
    deliveries: [],
    failAppendToSent: false,
    wrongPasswords: 0,
    seed(mail) {
      const body = mail.html
        ? `Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n${mail.html.replace(/=/g, '=3D')}`
        : `Content-Type: text/plain; charset=utf-8\r\n\r\n${mail.text ?? ''}`
      const source = `From: ${mail.from}\r\nSubject: ${mail.subject}\r\nDate: Tue, 20 Oct 2026 10:00:00 +0000\r\nMessage-ID: <seed${uid + 1}@example.test>\r\nMIME-Version: 1.0\r\n${body}\r\n`
      const id = ++uid
      box('INBOX').push({ uid: id, source, flags: new Set() })
      return { id: `INBOX:${id}`, query: mail.subject.split(' ')[0]!.toLowerCase() }
    },
    sentCount: () => state.deliveries.length,
    draftCount: () => box('Drafts').length,
    labelsOf: (id) => {
      const cut = id.lastIndexOf(':')
      const found = box(decodeURIComponent(id.slice(0, cut))).find((m) => m.uid === Number(id.slice(cut + 1)))
      return [...(found?.flags ?? [])].map((f) => (f === '\\Seen' ? 'seen' : f === '\\Flagged' ? 'flagged' : f))
    },
    async openImap(_config, password) {
      if (password !== expectedPassword) {
        state.wrongPasswords += 1
        throw new Error('auth failed')
      }
      const port: ImapPort = {
        async search(mailbox, text, limit) {
          const needle = text.toLowerCase()
          return [...box(mailbox)]
            .reverse()
            .filter((m) => {
              const p = parseMessage(m.source)
              return `${decodeHeader(p.headers.get('subject') ?? '')} ${p.text ?? ''} ${p.html ?? ''}`.toLowerCase().includes(needle)
            })
            .slice(0, limit)
            .map((m) => ({ uid: m.uid, source: m.source }))
        },
        async findByMessageId(mailbox, messageId) {
          const found = box(mailbox).find((m) => parseMessage(m.source).headers.get('message-id') === messageId)
          return found ? { uid: found.uid } : null
        },
        async getFlags(mailbox, id) {
          return [...(box(mailbox).find((m) => m.uid === id)?.flags ?? [])]
        },
        async setFlags(mailbox, id, add, remove) {
          const m = box(mailbox).find((x) => x.uid === id)
          if (!m) throw new Error('no such message')
          for (const f of remove) m.flags.delete(f)
          for (const f of add) m.flags.add(f)
        },
        async append(mailbox, raw, flags) {
          if (mailbox === 'Sent' && state.failAppendToSent) throw new Error('append failed')
          const id = ++uid
          box(mailbox).push({ uid: id, source: raw, flags: new Set(flags) })
          return { uid: id }
        },
        async remove(mailbox, id) {
          boxes.set(mailbox, box(mailbox).filter((m) => m.uid !== id))
        },
        async noop() {},
        async close() {},
      }
      return port
    },
    openSmtp(_config, password) {
      return {
        async send(message) {
          if (password !== expectedPassword) {
            state.wrongPasswords += 1
            throw new Error('auth failed')
          }
          state.deliveries.push(message)
        },
      }
    },
  }
  return state
}
