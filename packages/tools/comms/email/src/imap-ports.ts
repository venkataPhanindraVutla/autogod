/** Server settings for one account. The address is the From for sends and drafts. */
export interface ImapAccountConfig {
  address: string
  imap: { host: string; port: number; secure: boolean; user: string }
  smtp: { host: string; port: number; secure: boolean; user: string }
  inbox_mailbox: string
  sent_mailbox: string
  drafts_mailbox: string
}

export interface ImapMessage {
  uid: number
  /** Full RFC 822 source as a binary (latin1) string. */
  source: string
}

/** What the connector needs from an IMAP session. Real: imapflow. Tests: an in-memory fake. */
export interface ImapPort {
  /** Newest first. */
  search(mailbox: string, text: string, limit: number): Promise<ImapMessage[]>
  findByMessageId(mailbox: string, messageId: string): Promise<{ uid: number } | null>
  getFlags(mailbox: string, uid: number): Promise<string[]>
  setFlags(mailbox: string, uid: number, add: string[], remove: string[]): Promise<void>
  append(mailbox: string, raw: string, flags: string[]): Promise<{ uid: number }>
  remove(mailbox: string, uid: number): Promise<void>
  noop(): Promise<void>
  close(): Promise<void>
}

export interface SmtpPort {
  /** Delivers a prebuilt message to the envelope recipients. Bcc is only in `recipients`. */
  send(message: { from: string; recipients: string[]; raw: string }): Promise<void>
}
