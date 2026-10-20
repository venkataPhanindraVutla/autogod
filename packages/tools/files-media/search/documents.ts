import { inflateRawSync, inflateSync } from 'node:zlib'

const LOCAL = 0x04034b50
const CENTRAL = 0x02014b50

function pdfLiterals(content: string): string {
  const lines: string[] = []
  const re = /\((?:\\.|[^\\)])*\)/g
  let match: RegExpExecArray | null
  while ((match = re.exec(content)) !== null) {
    lines.push(decodePdfLiteral(match[0].slice(1, -1)))
  }
  return lines.join('\n')
}

function decodePdfLiteral(body: string): string {
  let out = ''
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i]
    if (char !== '\\') {
      out += char ?? ''
      continue
    }
    const next = body[i + 1]
    if (next === undefined) break
    if (next === 'n') {
      out += '\n'
      i += 1
      continue
    }
    if (next === 'r') {
      out += '\r'
      i += 1
      continue
    }
    if (next === 't') {
      out += '\t'
      i += 1
      continue
    }
    if (next === 'b') {
      out += '\b'
      i += 1
      continue
    }
    if (next === 'f') {
      out += '\f'
      i += 1
      continue
    }
    if (next === '(' || next === ')' || next === '\\') {
      out += next
      i += 1
      continue
    }
    if (next >= '0' && next <= '7') {
      let octal = next
      let cursor = i + 2
      for (let extra = 0; extra < 2 && cursor < body.length; extra += 1, cursor += 1) {
        const digit = body[cursor]
        if (digit === undefined || digit < '0' || digit > '7') break
        octal += digit
      }
      out += String.fromCharCode(Number.parseInt(octal, 8))
      i += octal.length
      continue
    }
    if (next === '\n' || next === '\r') {
      i += 1
      if (next === '\r' && body[i + 1] === '\n') i += 1
      continue
    }
    out += next
    i += 1
  }
  return out
}

/** FlateDecode streams use a zlib wrapper. Length is taken from the dictionary, not a scan for `endstream`, because compressed bytes can contain that word. */
export function extractPdfText(bytes: Buffer): string {
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new Error('unreadable pdf')
  }
  const source = bytes.toString('latin1')
  const parts: string[] = []
  const re = /<<([^>]*)>>\s*stream\r?\n/g
  let match: RegExpExecArray | null
  while ((match = re.exec(source)) !== null) {
    const dict = match[1] ?? ''
    const lengthMatch = /\/Length\s+(\d+)/.exec(dict)
    if (!lengthMatch?.[1]) continue
    const length = Number(lengthMatch[1])
    const start = match.index + match[0].length
    const raw = bytes.subarray(start, start + length)
    let decoded: Buffer
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        decoded = inflateSync(raw)
      } catch {
        throw new Error('unreadable pdf')
      }
    } else {
      decoded = raw
    }
    const text = pdfLiterals(decoded.toString('latin1'))
    if (text.length > 0) parts.push(text)
    re.lastIndex = start + length
  }
  return parts.join('\n')
}

function decodeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function docxParagraphs(xml: string): string {
  return xml
    .split(/<\/w:p>/)
    .map((paragraph) => {
      const bits = [...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>/g)].map((match) =>
        decodeXml(match[1] ?? ''),
      )
      return bits.join('')
    })
    .filter((paragraph) => paragraph.length > 0)
    .join('\n')
}

function readZipEntry(bytes: Buffer, wanted: string): Buffer | null {
  let offset = 0
  while (offset + 30 <= bytes.length) {
    const signature = bytes.readUInt32LE(offset)
    if (signature === CENTRAL) break
    if (signature !== LOCAL) throw new Error('unreadable docx')
    const flags = bytes.readUInt16LE(offset + 6)
    const method = bytes.readUInt16LE(offset + 8)
    const compressedSize = bytes.readUInt32LE(offset + 18)
    const nameLength = bytes.readUInt16LE(offset + 26)
    const extraLength = bytes.readUInt16LE(offset + 28)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLength + extraLength
    if (dataStart > bytes.length) throw new Error('unreadable docx')
    const name = bytes.subarray(nameStart, nameStart + nameLength).toString('utf8')
    if ((flags & 0x08) !== 0 && compressedSize === 0) throw new Error('unreadable docx')
    if (dataStart + compressedSize > bytes.length) throw new Error('unreadable docx')
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    if (name === wanted) {
      if (method === 0) return Buffer.from(compressed)
      if (method === 8) {
        try {
          return inflateRawSync(compressed)
        } catch {
          throw new Error('unreadable docx')
        }
      }
      throw new Error('unreadable docx')
    }
    offset = dataStart + compressedSize
  }
  return null
}

export function extractDocxText(bytes: Buffer): string {
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== LOCAL) throw new Error('unreadable docx')
  const xml = readZipEntry(bytes, 'word/document.xml')
  if (!xml) throw new Error('unreadable docx')
  return docxParagraphs(xml.toString('utf8'))
}

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'csv'])

export function extractDocumentText(extension: string, bytes: Buffer): string | null {
  if (extension === 'pdf') return extractPdfText(bytes)
  if (extension === 'docx') return extractDocxText(bytes)
  if (TEXT_EXTENSIONS.has(extension)) return bytes.toString('utf8')
  return null
}
