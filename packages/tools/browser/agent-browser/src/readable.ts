/**
 * Readability-style main-content extraction, written locally (no
 * dependency). Input is serialized HTML from the driver; output is Markdown
 * plus tables as arrays. Everything returned is page-controlled text and
 * the tool tags it untrusted. Pure and synchronous so fixtures can test it.
 */

interface El {
  tag: string
  attrs: Record<string, string>
  children: Node[]
  parent: El | null
}
type Node = El | string

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'])
const RAW = new Set(['script', 'style', 'textarea', 'title'])
/** Never part of the readable content. */
const DROP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'object', 'embed', 'form', 'select', 'button', 'input', 'head', 'dialog'])
const CHROME = new Set(['nav', 'footer', 'aside', 'header'])
const UNLIKELY = /comment|sidebar|footer|nav|menu|\bads?\b|ad-|advert|cookie|banner|popup|modal|share|social|related|promo|newsletter|breadcrumb|pagination/i
const LIKELY = /article|main|content|body|post|entry|text|receipt|invoice|order/i
const BLOCK = new Set(['p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'li', 'blockquote', 'pre', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'td', 'th', 'figure', 'figcaption', 'dl', 'dt', 'dd', 'hr', 'br'])

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...', copy: '(c)' }

function decode(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    return ENTITIES[body.toLowerCase()] ?? whole
  })
}

function parse(html: string): El {
  const root: El = { tag: '#root', attrs: {}, children: [], parent: null }
  let current = root
  const tag = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[^>]*>|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
  let last = 0
  const text = (value: string): void => {
    if (value.length > 0) current.children.push(decode(value))
  }
  for (let m = tag.exec(html); m; m = tag.exec(html)) {
    text(html.slice(last, m.index))
    last = tag.lastIndex
    const name = m[2]?.toLowerCase()
    if (!name) continue
    if (m[1] === '/') {
      let up: El | null = current
      while (up && up.tag !== name) up = up.parent
      if (up?.parent) current = up.parent
      continue
    }
    const attrs: Record<string, string> = {}
    for (const a of (m[3] ?? '').matchAll(/([^\s=/"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
      attrs[a[1]!.toLowerCase()] = decode(a[2] ?? a[3] ?? a[4] ?? '')
    }
    const el: El = { tag: name, attrs, children: [], parent: current }
    current.children.push(el)
    if (VOID.has(name) || (m[3] ?? '').trimEnd().endsWith('/')) continue
    if (RAW.has(name)) {
      const close = new RegExp(`</${name}\\s*>`, 'ig')
      close.lastIndex = last
      const end = close.exec(html)
      const stop = end ? end.index : html.length
      if (name === 'title') el.children.push(decode(html.slice(last, stop)))
      last = end ? close.lastIndex : html.length
      tag.lastIndex = last
      continue
    }
    current = el
  }
  text(html.slice(last))
  return root
}

function elements(node: El): El[] {
  return node.children.filter((c): c is El => typeof c !== 'string')
}

function plain(node: Node): string {
  if (typeof node === 'string') return node
  if (DROP.has(node.tag)) return ''
  return node.children.map(plain).join(' ')
}

function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function linkDensity(node: El): number {
  const total = squash(plain(node)).length
  if (total === 0) return 0
  let linked = 0
  const walk = (n: El): void => {
    if (n.tag === 'a') linked += squash(plain(n)).length
    else for (const c of elements(n)) walk(c)
  }
  walk(node)
  return linked / total
}

function hidden(el: El): boolean {
  return 'hidden' in el.attrs || el.attrs['aria-hidden'] === 'true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.attrs.style ?? '')
}

function unlikely(el: El): boolean {
  const label = `${el.attrs.class ?? ''} ${el.attrs.id ?? ''} ${el.attrs.role ?? ''}`
  if (/navigation|banner|complementary|contentinfo|search/.test(el.attrs.role ?? '')) return true
  return UNLIKELY.test(label) && !LIKELY.test(label)
}

/** Removes non-content nodes in place. */
function prune(node: El): void {
  node.children = node.children.filter((child) => {
    if (typeof child === 'string') return true
    if (DROP.has(child.tag) || hidden(child)) return false
    if (CHROME.has(child.tag) && child.tag !== 'header') return false
    if (child.tag === 'header' && !elements(child).some((c) => /^h[1-6]$/.test(c.tag))) return false
    if (unlikely(child) && child.tag !== 'body' && child.tag !== 'html') return false
    prune(child)
    return true
  })
}

function find(node: El, tag: string): El[] {
  const out: El[] = []
  const walk = (n: El): void => {
    for (const c of elements(n)) {
      if (c.tag === tag) out.push(c)
      walk(c)
    }
  }
  walk(node)
  return out
}

function score(root: El): El {
  const scored = new Map<El, number>()
  const add = (el: El | null, value: number): void => {
    if (el) scored.set(el, (scored.get(el) ?? 0) + value)
  }
  for (const el of find(root, 'p').concat(find(root, 'pre'), find(root, 'td'), find(root, 'li'), find(root, 'table'))) {
    const text = squash(plain(el))
    if (text.length < 25) continue
    const value = 1 + (text.match(/,/g)?.length ?? 0) + Math.min(Math.floor(text.length / 100), 3)
    add(el.parent, value)
    add(el.parent?.parent ?? null, value / 2)
  }
  let best: El | null = null
  let top = 0
  for (const [el, raw] of scored) {
    if (el.tag === '#root') continue
    const adjusted = raw * (1 - linkDensity(el))
    if (adjusted > top) {
      top = adjusted
      best = el
    }
  }
  return best ?? find(root, 'body')[0] ?? root
}

function pick(root: El): El {
  const semantic = [...find(root, 'article'), ...find(root, 'main')].filter((el) => squash(plain(el)).length >= 200)
  if (semantic.length > 0) {
    return semantic.reduce((a, b) => (squash(plain(b)).length > squash(plain(a)).length ? b : a))
  }
  return score(root)
}

export interface ReadableTable {
  caption?: string
  rows: string[][]
}

export interface Readable {
  title: string
  markdown: string
  tables: ReadableTable[]
  truncated: boolean
}

export interface ReadableLimits {
  maxChars: number
  maxTables: number
  maxRows: number
}

export const DEFAULT_LIMITS: ReadableLimits = { maxChars: 20_000, maxTables: 20, maxRows: 200 }

function cellText(el: El): string {
  return squash(plain(el)).replace(/\|/g, '/')
}

function tableOf(el: El, limits: ReadableLimits): ReadableTable {
  const rows: string[][] = []
  for (const tr of find(el, 'tr')) {
    const cells = elements(tr).filter((c) => c.tag === 'td' || c.tag === 'th').map(cellText)
    if (cells.length > 0 && rows.length < limits.maxRows) rows.push(cells)
  }
  const caption = find(el, 'caption')[0]
  const out: ReadableTable = { rows }
  if (caption) out.caption = squash(plain(caption))
  return out
}

function inline(node: Node): string {
  if (typeof node === 'string') return node.replace(/\s+/g, ' ')
  if (DROP.has(node.tag)) return ''
  const inner = node.children.map(inline).join('')
  switch (node.tag) {
    case 'br':
      return '\n'
    case 'strong':
    case 'b':
      return inner.trim() ? `**${inner.trim()}**` : ''
    case 'em':
    case 'i':
      return inner.trim() ? `*${inner.trim()}*` : ''
    case 'code':
      return inner.trim() ? `\`${inner.trim()}\`` : ''
    case 'a': {
      const href = node.attrs.href ?? ''
      // Script and data URLs are never kept; the text stays.
      if (!/^(https?:|mailto:|\/|#|\.)/i.test(href) || inner.trim() === '') return inner
      return `[${inner.trim()}](${href})`
    }
    case 'img':
      return node.attrs.alt ? node.attrs.alt : ''
    default:
      return inner
  }
}

export function readPage(html: string, limits: ReadableLimits = DEFAULT_LIMITS): Readable {
  const tree = parse(html)
  const title = squash(plain(find(tree, 'title')[0] ?? ''))
  const body = find(tree, 'body')[0] ?? tree
  prune(body)
  const main = pick(body)
  const tables: ReadableTable[] = []
  const lines: string[] = []

  const emit = (text: string): void => {
    if (text.trim()) lines.push(text.trim())
  }

  const block = (node: Node, listDepth: number): void => {
    if (typeof node === 'string') return emit(node.replace(/\s+/g, ' '))
    if (DROP.has(node.tag)) return
    const tag = node.tag
    if (/^h[1-6]$/.test(tag)) return emit(`${'#'.repeat(Number(tag[1]))} ${squash(inline(node))}`)
    if (tag === 'p' || tag === 'figcaption' || tag === 'dt' || tag === 'dd') return emit(inline(node).replace(/ *\n */g, '\n'))
    if (tag === 'pre') return emit(`\`\`\`\n${plain(node).replace(/\s+$/, '')}\n\`\`\``)
    if (tag === 'blockquote') {
      const inner = squash(inline(node))
      return emit(`> ${inner}`)
    }
    if (tag === 'hr') return emit('---')
    if (tag === 'ul' || tag === 'ol') {
      let n = 0
      for (const li of elements(node).filter((c) => c.tag === 'li')) {
        n += 1
        const own = li.children.filter((c) => typeof c === 'string' || !['ul', 'ol'].includes(c.tag))
        const marker = tag === 'ol' ? `${n}.` : '-'
        emit(`${'  '.repeat(listDepth)}${marker} ${squash(own.map(inline).join(''))}`)
        for (const nested of elements(li).filter((c) => c.tag === 'ul' || c.tag === 'ol')) block(nested, listDepth + 1)
      }
      return
    }
    if (tag === 'table') {
      if (linkDensity(node) > 0.8) return
      const table = tableOf(node, limits)
      if (table.rows.length === 0) return
      if (tables.length < limits.maxTables) tables.push(table)
      const width = Math.max(...table.rows.map((r) => r.length))
      const pad = (r: string[]): string => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`
      const [head, ...rest] = table.rows
      if (table.caption) emit(`**${table.caption}**`)
      emit([pad(head!), `|${' --- |'.repeat(width)}`, ...rest.map(pad)].join('\n'))
      return
    }
    // Containers: drop link farms, then recurse. Loose inline runs form a paragraph.
    if (BLOCK.has(tag) && tag !== 'li' && linkDensity(node) > 0.6 && squash(plain(node)).length < 200) return
    let run: Node[] = []
    const flush = (): void => {
      emit(run.map(inline).join('').replace(/ *\n */g, '\n'))
      run = []
    }
    for (const child of node.children) {
      if (typeof child === 'string' || !BLOCK.has(child.tag) && !/^h[1-6]$/.test(child.tag)) run.push(child)
      else {
        flush()
        block(child, listDepth)
      }
    }
    flush()
  }

  block(main, 0)
  let markdown = lines.join('\n\n')
  let truncated = false
  if (markdown.length > limits.maxChars) {
    markdown = markdown.slice(0, limits.maxChars)
    truncated = true
  }
  return { title, markdown, tables, truncated }
}
