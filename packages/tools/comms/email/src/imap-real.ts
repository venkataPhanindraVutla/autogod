/// <reference path="./types/nodemailer.d.ts" />
import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'
import { GatewayError } from '@omnis/comms-gateway'
import type { ImapAccountConfig, ImapPort, SmtpPort } from './imap-ports.js'

/** Real imapflow session. Thin on purpose: all logic is tested through `ImapPort` fakes. */
export async function openImapflow(config: ImapAccountConfig, password: string): Promise<ImapPort> {
  const client = new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: config.imap.secure,
    auth: { user: config.imap.user, pass: password },
    logger: false,
  })
  try {
    await client.connect()
  } catch {
    throw new GatewayError('E_DENIED', 'the IMAP server refused the connection or the password; check the account')
  }
  const open = async (mailbox: string): Promise<void> => {
    await client.mailboxOpen(mailbox)
  }
  return {
    async search(mailbox, text, limit) {
      await open(mailbox)
      const uids = (await client.search({ text }, { uid: true })) || []
      const newest = uids.slice(-limit).reverse()
      const out: { uid: number; source: string }[] = []
      for (const uid of newest) {
        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
        if (msg && msg.source) out.push({ uid, source: msg.source.toString('latin1') })
      }
      return out
    },
    async findByMessageId(mailbox, messageId) {
      await open(mailbox)
      const uids = (await client.search({ header: { 'message-id': messageId } }, { uid: true })) || []
      return uids.length > 0 ? { uid: uids[0]! } : null
    },
    async getFlags(mailbox, uid) {
      await open(mailbox)
      const msg = await client.fetchOne(String(uid), { flags: true }, { uid: true })
      return msg && msg.flags ? [...msg.flags] : []
    },
    async setFlags(mailbox, uid, add, remove) {
      await open(mailbox)
      if (add.length) await client.messageFlagsAdd(String(uid), add, { uid: true })
      if (remove.length) await client.messageFlagsRemove(String(uid), remove, { uid: true })
    },
    async append(mailbox, raw, flags) {
      const out = await client.append(mailbox, Buffer.from(raw, 'latin1'), flags)
      return { uid: out && out.uid ? out.uid : 0 }
    },
    async remove(mailbox, uid) {
      await open(mailbox)
      await client.messageDelete(String(uid), { uid: true })
    },
    async noop() {
      await client.noop()
    },
    async close() {
      await client.logout().catch(() => undefined)
    },
  }
}

/** Real SMTP delivery through nodemailer using a prebuilt message and explicit envelope. */
export function openNodemailer(config: ImapAccountConfig, password: string): SmtpPort {
  const transport = nodemailer.createTransport({
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    auth: { user: config.smtp.user, pass: password },
  })
  return {
    async send(message) {
      try {
        await transport.sendMail({ envelope: { from: message.from, to: message.recipients }, raw: Buffer.from(message.raw, 'latin1') })
      } catch {
        throw new GatewayError('E_UNSUPPORTED', 'the SMTP server did not accept the message')
      } finally {
        transport.close()
      }
    },
  }
}
