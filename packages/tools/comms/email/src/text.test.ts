import { describe, expect, it } from 'vitest'
import { GatewayError } from '@omnis/comms-gateway'
import { buildMime, checkAddress } from './mime.js'
import { decodeHeader, parseMessage } from './mime-parse.js'
import { cap, htmlToText } from './text.js'

describe('htmlToText', () => {
  it('removes tags, scripts, styles and comments and decodes entities', () => {
    const out = htmlToText('<!-- hidden --><style>a{}</style><script>x()</script><p>Hello&nbsp;<b>world</b> &lt;3</p><br>Bye')
    expect(out).toBe('Hello world <3\n\nBye')
  })
  it('caps long text with an ellipsis', () => {
    expect(cap('abcdef', 4)).toBe('abc…')
  })
})

describe('mime', () => {
  it('round-trips a message with a non-ASCII subject and an attachment, without a Bcc header when not kept', () => {
    const raw = buildMime({
      from: 'me@corp.test',
      to: ['a@example.test'],
      bcc: ['hidden@example.test'],
      subject: 'Café report',
      body: 'Body ✓',
      messageId: '<x@omnis.local>',
      attachments: [{ name: 'a.txt', data: Buffer.from('hi') }],
    })
    expect(raw).not.toMatch(/^Bcc:/m)
    const parsed = parseMessage(raw)
    expect(decodeHeader(parsed.headers.get('subject')!)).toBe('Café report')
    expect(parsed.text).toBe('Body ✓')
    expect(parsed.headers.get('message-id')).toBe('<x@omnis.local>')
  })
  it('rejects addresses that could inject headers (failure path)', () => {
    expect(() => checkAddress('a@b.test\r\nBcc: x@y.test')).toThrow(GatewayError)
    expect(() => checkAddress('Name <a@b.test>')).toThrow(GatewayError)
    expect(checkAddress('a@b.test')).toBe('a@b.test')
  })
  it('parses quoted-printable HTML parts', () => {
    const parsed = parseMessage('Subject: =?utf-8?B?SGk=?=\r\nContent-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>caf=C3=A9 =3D ok</p>')
    expect(parsed.html).toBe('<p>café = ok</p>')
  })
})
