/**
 * Minimal XML tree for OOXML parts. It keeps attribute text verbatim so an
 * untouched element serializes byte-for-byte, and it rejects anything that is
 * not well formed, which doubles as the validator for generated output.
 */
export interface XmlElement {
  kind: 'element'
  name: string
  attrs: string
  children: XmlNode[]
  selfClosing: boolean
}

export interface XmlText {
  kind: 'text'
  /** Raw, still entity-encoded. Also holds comments, CDATA and processing instructions verbatim. */
  raw: string
}

export type XmlNode = XmlElement | XmlText

export class XmlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'XmlError'
  }
}

export interface XmlDocument {
  prolog: string
  root: XmlElement
}

const NAME = /^[A-Za-z_][\w.:-]*/
const MAX_DEPTH = 256

export function parseXml(source: string): XmlDocument {
  let pos = 0
  let prolog = ''
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source

  // Prolog: declaration, comments, doctype-free. A DOCTYPE is refused (entity expansion).
  for (;;) {
    const rest = text.slice(pos)
    const ws = /^\s+/.exec(rest)
    if (ws) {
      prolog += ws[0]
      pos += ws[0].length
      continue
    }
    if (rest.startsWith('<?')) {
      const end = text.indexOf('?>', pos)
      if (end < 0) throw new XmlError('unterminated processing instruction')
      prolog += text.slice(pos, end + 2)
      pos = end + 2
      continue
    }
    if (rest.startsWith('<!--')) {
      const end = text.indexOf('-->', pos)
      if (end < 0) throw new XmlError('unterminated comment')
      prolog += text.slice(pos, end + 3)
      pos = end + 3
      continue
    }
    break
  }
  if (text.startsWith('<!DOCTYPE', pos)) throw new XmlError('DOCTYPE is not allowed')

  const stack: XmlElement[] = []
  let root: XmlElement | null = null

  while (pos < text.length) {
    if (text[pos] !== '<') {
      const next = text.indexOf('<', pos)
      const end = next < 0 ? text.length : next
      const raw = text.slice(pos, end)
      pos = end
      const parent = stack[stack.length - 1]
      if (!parent) {
        if (raw.trim() !== '') throw new XmlError('text outside the root element')
        continue
      }
      if (/&(?![A-Za-z]+;|#\d+;|#x[0-9A-Fa-f]+;)/.test(raw)) throw new XmlError('bad entity reference')
      parent.children.push({ kind: 'text', raw })
      continue
    }
    if (text.startsWith('<!--', pos)) {
      const end = text.indexOf('-->', pos)
      if (end < 0) throw new XmlError('unterminated comment')
      stack[stack.length - 1]?.children.push({ kind: 'text', raw: text.slice(pos, end + 3) })
      pos = end + 3
      continue
    }
    if (text.startsWith('<![CDATA[', pos)) {
      const end = text.indexOf(']]>', pos)
      if (end < 0 || stack.length === 0) throw new XmlError('bad CDATA section')
      stack[stack.length - 1]!.children.push({ kind: 'text', raw: text.slice(pos, end + 3) })
      pos = end + 3
      continue
    }
    if (text.startsWith('<?', pos)) {
      const end = text.indexOf('?>', pos)
      if (end < 0 || stack.length === 0) throw new XmlError('bad processing instruction')
      stack[stack.length - 1]!.children.push({ kind: 'text', raw: text.slice(pos, end + 2) })
      pos = end + 2
      continue
    }
    if (text.startsWith('</', pos)) {
      const end = text.indexOf('>', pos)
      if (end < 0) throw new XmlError('unterminated end tag')
      const name = text.slice(pos + 2, end).trim()
      const open = stack.pop()
      if (!open || open.name !== name) throw new XmlError(`mismatched end tag </${name}>`)
      pos = end + 1
      if (stack.length === 0) {
        if (text.slice(pos).trim() !== '') throw new XmlError('content after the root element')
        pos = text.length
      }
      continue
    }
    // start tag, scanning quoted attribute values so '>' inside them is fine
    const nameMatch = NAME.exec(text.slice(pos + 1, pos + 200))
    if (!nameMatch) throw new XmlError('bad element name')
    const name = nameMatch[0]
    let cursor = pos + 1 + name.length
    let quote: string | null = null
    for (; cursor < text.length; cursor += 1) {
      const ch = text[cursor]!
      if (quote) {
        if (ch === quote) quote = null
      } else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '>') break
    }
    if (cursor >= text.length) throw new XmlError('unterminated start tag')
    let attrs = text.slice(pos + 1 + name.length, cursor)
    const selfClosing = attrs.endsWith('/')
    if (selfClosing) attrs = attrs.slice(0, -1)
    if (attrs !== '' && !/^(\s+[A-Za-z_][\w.:-]*\s*=\s*("[^"<]*"|'[^'<]*'))*\s*$/.test(attrs)) {
      throw new XmlError(`bad attributes on <${name}>`)
    }
    const element: XmlElement = { kind: 'element', name, attrs, children: [], selfClosing }
    const parent = stack[stack.length - 1]
    if (parent) parent.children.push(element)
    else if (root) throw new XmlError('more than one root element')
    else root = element
    pos = cursor + 1
    if (!selfClosing) {
      stack.push(element)
      if (stack.length > MAX_DEPTH) throw new XmlError('nesting is too deep')
    } else if (stack.length === 0) {
      if (text.slice(pos).trim() !== '') throw new XmlError('content after the root element')
      pos = text.length
    }
  }
  if (stack.length > 0) throw new XmlError(`unclosed element <${stack[stack.length - 1]!.name}>`)
  if (!root) throw new XmlError('no root element')
  return { prolog, root }
}

export function serializeXml(doc: XmlDocument): string {
  return doc.prolog + serializeNode(doc.root)
}

export function serializeNode(node: XmlNode): string {
  if (node.kind === 'text') return node.raw
  if (node.children.length === 0 && node.selfClosing) return `<${node.name}${node.attrs}/>`
  if (node.children.length === 0 && !node.selfClosing) return `<${node.name}${node.attrs}></${node.name}>`
  return `<${node.name}${node.attrs}>${node.children.map(serializeNode).join('')}</${node.name}>`
}

export function decodeEntities(raw: string): string {
  return raw.replace(/&(#x[0-9A-Fa-f]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, body: string) => {
    if (body === 'amp') return '&'
    if (body === 'lt') return '<'
    if (body === 'gt') return '>'
    if (body === 'quot') return '"'
    if (body === 'apos') return "'"
    const code = body.startsWith('#x') ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10)
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })
}

export function encodeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function encodeAttr(value: string): string {
  return encodeText(value).replace(/"/g, '&quot;')
}

export function el(name: string, attrs: Record<string, string> = {}, children: XmlNode[] = []): XmlElement {
  const text = Object.entries(attrs)
    .map(([key, value]) => ` ${key}="${encodeAttr(value)}"`)
    .join('')
  return { kind: 'element', name, attrs: text, children, selfClosing: children.length === 0 }
}

export function textNode(value: string): XmlText {
  return { kind: 'text', raw: encodeText(value) }
}

export function attr(element: XmlElement, name: string): string | undefined {
  const match = new RegExp(`\\s${name.replace(/[.:]/g, '\\$&')}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(element.attrs)
  if (!match) return undefined
  return decodeEntities(match[1] ?? match[2] ?? '')
}

export function isEl(node: XmlNode | undefined, name?: string): node is XmlElement {
  return node !== undefined && node.kind === 'element' && (name === undefined || node.name === name)
}

export function childEls(element: XmlElement, name?: string): XmlElement[] {
  return element.children.filter((child): child is XmlElement => isEl(child, name))
}

export function walk(node: XmlNode, visit: (element: XmlElement, parent: XmlElement | null) => void, parent: XmlElement | null = null): void {
  if (node.kind !== 'element') return
  visit(node, parent)
  for (const child of [...node.children]) walk(child, visit, node)
}
