import { Buffer } from 'node:buffer'

export interface ParsedMessage {
  headers: Map<string, string>
  text?: string
  html?: string
}

function splitHead(raw: string): { head: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw)
  if (!match) return { head: raw, body: '' }
  return { head: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) }
}

function parseHeaders(head: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon < 1) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (!map.has(name)) map.set(name, line.slice(colon + 1).trim())
  }
  return map
}

function param(header: string, name: string): string | undefined {
  const m = new RegExp(`${name}\\s*=\\s*(?:"([^"]*)"|([^;\\s]+))`, 'i').exec(header)
  return m ? (m[1] ?? m[2]) : undefined
}

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder(charset ?? 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function decodeQuotedPrintable(text: string): Buffer {
  const joined = text.replace(/=\r?\n/g, '')
  const bytes: number[] = []
  for (let i = 0; i < joined.length; i += 1) {
    const hex = joined.slice(i + 1, i + 3)
    if (joined[i] === '=' && /^[0-9a-f]{2}$/i.test(hex)) {
      bytes.push(parseInt(hex, 16))
      i += 2
    } else bytes.push(joined.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

/** RFC 2047 encoded words in headers such as Subject and From. */
export function decodeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_all, charset: string, enc: string, data: string) => {
    const bytes =
      enc.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64')
        : decodeQuotedPrintable(data.replace(/_/g, ' '))
    return decodeBytes(bytes, charset)
  })
}

function bodyText(body: string, encoding: string, charset: string | undefined): string {
  const cte = encoding.toLowerCase()
  if (cte === 'base64') return decodeBytes(Buffer.from(body.replace(/\s+/g, ''), 'base64'), charset)
  if (cte === 'quoted-printable') return decodeBytes(decodeQuotedPrintable(body), charset)
  return decodeBytes(Buffer.from(body, 'latin1'), charset)
}

function walk(raw: string, out: { text?: string; html?: string }, depth: number): Map<string, string> {
  const { head, body } = splitHead(raw)
  const headers = parseHeaders(head)
  const type = (headers.get('content-type') ?? 'text/plain').toLowerCase()
  const disposition = (headers.get('content-disposition') ?? '').toLowerCase()
  if (type.startsWith('multipart/') && depth < 8) {
    const boundary = param(headers.get('content-type') ?? '', 'boundary')
    if (boundary) {
      for (const chunk of body.split(`--${boundary}`).slice(1)) {
        if (chunk.startsWith('--')) break
        walk(chunk.replace(/^\r?\n/, ''), out, depth + 1)
      }
    }
    return headers
  }
  if (disposition.startsWith('attachment')) return headers
  const charset = param(headers.get('content-type') ?? '', 'charset')
  if (type.startsWith('text/plain') && out.text === undefined) {
    out.text = bodyText(body, headers.get('content-transfer-encoding') ?? '7bit', charset)
  } else if (type.startsWith('text/html') && out.html === undefined) {
    out.html = bodyText(body, headers.get('content-transfer-encoding') ?? '7bit', charset)
  }
  return headers
}

/** Parses an RFC 822 message. `raw` is a binary (latin1) string or a Buffer. */
export function parseMessage(raw: Buffer | string): ParsedMessage {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1')
  const out: { text?: string; html?: string } = {}
  const headers = walk(text, out, 0)
  return { headers, ...out }
}
