import { randomUUID } from 'node:crypto'
import { GatewayError } from '@omnis/comms-gateway'

const ADDRESS = /^[^\s<>",;:()[\]\\]+@[^\s<>",;:()[\]\\]+$/

/** Header injection guard: addresses come from the model, so only plain addr-spec forms pass. */
export function checkAddress(address: string): string {
  if (!ADDRESS.test(address)) throw new GatewayError('E_DENIED', 'a recipient is not a valid email address')
  return address
}

function headerValue(value: string): string {
  const flat = value.replace(/[\r\n]+/g, ' ').trim()
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`
}

function wrap64(data: Buffer): string {
  return (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n')
}

/** Domain-independent so a resume can rebuild it from the client id alone. */
export function newMessageId(clientId: string | undefined): string {
  return `<${clientId ?? randomUUID()}@omnis.local>`
}

export interface MimeInput {
  from: string
  to: string[]
  cc?: string[] | undefined
  bcc?: string[] | undefined
  /** Gmail and drafts keep the Bcc header; SMTP delivery must not. */
  keepBcc?: boolean
  subject?: string | undefined
  body: string
  messageId: string
  inReplyTo?: string | undefined
  attachments?: { name: string; data: Buffer }[] | undefined
  date?: Date | undefined
}

/** Minimal RFC 5322 plain-text builder. No HTML composition (out of scope). */
export function buildMime(input: MimeInput): string {
  const headers: string[] = [
    `From: ${checkAddress(input.from)}`,
    `To: ${input.to.map(checkAddress).join(', ')}`,
  ]
  if (input.cc?.length) headers.push(`Cc: ${input.cc.map(checkAddress).join(', ')}`)
  if (input.keepBcc && input.bcc?.length) headers.push(`Bcc: ${input.bcc.map(checkAddress).join(', ')}`)
  headers.push(
    `Subject: ${headerValue(input.subject ?? '')}`,
    `Date: ${(input.date ?? new Date()).toUTCString()}`,
    `Message-ID: ${input.messageId.replace(/[\r\n]/g, '')}`,
    'MIME-Version: 1.0',
  )
  if (input.inReplyTo) headers.push(`In-Reply-To: ${input.inReplyTo.replace(/[\r\n]/g, '')}`)
  const text = [
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap64(Buffer.from(input.body, 'utf8')),
  ].join('\r\n')
  if (!input.attachments?.length) return `${headers.join('\r\n')}\r\n${text}\r\n`
  const boundary = `omnis-${randomUUID()}`
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`)
  const parts = [`--${boundary}\r\n${text}`]
  for (const file of input.attachments) {
    const name = headerValue(file.name).replace(/"/g, "'")
    parts.push(
      `--${boundary}\r\nContent-Type: application/octet-stream; name="${name}"\r\nContent-Disposition: attachment; filename="${name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap64(file.data)}`,
    )
  }
  return `${headers.join('\r\n')}\r\n\r\n${parts.join('\r\n')}\r\n--${boundary}--\r\n`
}
