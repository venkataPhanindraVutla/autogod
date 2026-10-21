import { attr, childEls, decodeEntities, el, isEl, textNode, type XmlElement, type XmlNode } from './xml.js'

/**
 * Text inside a paragraph is spread over runs. A "segment" is a stretch of
 * consecutive plain-text runs (plus zero-width markers such as bookmarks)
 * whose concatenated text can be searched. Anything else, such as a
 * hyperlink, a field, a drawing or an existing tracked change, is a barrier:
 * a match never crosses it and its content is never rewritten.
 */
const TRANSPARENT = new Set([
  'w:bookmarkStart',
  'w:bookmarkEnd',
  'w:proofErr',
  'w:commentRangeStart',
  'w:commentRangeEnd',
  'w:permStart',
  'w:permEnd',
])

export interface Segment {
  from: number
  to: number
  text: string
}

export interface RunInfo {
  text: string
  rPr: XmlElement | null
}

function runInfo(node: XmlNode): RunInfo | 'transparent' | null {
  if (!isEl(node)) return null
  if (TRANSPARENT.has(node.name)) return 'transparent'
  if (node.name !== 'w:r') return null
  let text = ''
  let rPr: XmlElement | null = null
  for (const child of node.children) {
    if (child.kind === 'text') {
      if (child.raw.trim() !== '') return null
      continue
    }
    if (child.name === 'w:rPr') rPr = child
    else if (child.name === 'w:t') text += child.children.map((c) => (c.kind === 'text' ? decodeEntities(c.raw) : '')).join('')
    else if (child.name === 'w:tab' && child.children.length === 0) text += '\t'
    else if (child.name === 'w:br' && (attr(child, 'w:type') === undefined || attr(child, 'w:type') === 'textWrapping')) text += '\n'
    else if (child.name === 'w:commentReference') continue
    else return null
  }
  const onlyReference = text === '' && childEls(node, 'w:commentReference').length > 0
  return onlyReference ? 'transparent' : { text, rPr }
}

export function runText(node: XmlNode): string | null {
  const info = runInfo(node)
  return info === null || info === 'transparent' ? null : info.text
}

export function segmentsOf(paragraph: XmlElement): Segment[] {
  const result: Segment[] = []
  let current: Segment | null = null
  paragraph.children.forEach((child, index) => {
    const info = runInfo(child)
    if (info === null) {
      if (child.kind === 'text' && child.raw.trim() === '') return
      current = null
      return
    }
    if (!current) {
      current = { from: index, to: index, text: '' }
      result.push(current)
    }
    current.to = index + 1
    if (info !== 'transparent') current.text += info.text
  })
  return result
}

export function makeRun(source: XmlElement | null, rPr: XmlElement | null, text: string, deleted = false): XmlElement {
  const children: XmlNode[] = []
  if (rPr) children.push(structuredClone(rPr))
  const textName = deleted ? 'w:delText' : 'w:t'
  for (const piece of text.split(/(\t|\n)/)) {
    if (piece === '') continue
    if (piece === '\t') children.push(el('w:tab'))
    else if (piece === '\n') children.push(el('w:br'))
    else children.push(el(textName, { 'xml:space': 'preserve' }, [textNode(piece)]))
  }
  return { kind: 'element', name: 'w:r', attrs: source?.attrs ?? '', children, selfClosing: false }
}

function runAt(paragraph: XmlElement, index: number): { node: XmlElement; info: RunInfo } | null {
  const node = paragraph.children[index]
  if (!isEl(node)) return null
  const info = runInfo(node)
  return info && info !== 'transparent' ? { node, info } : null
}

/** Split the run that straddles `offset` (relative to the segment) so a boundary exists there. */
export function splitAt(paragraph: XmlElement, segment: number, offset: number): void {
  const seg = segmentsOf(paragraph)[segment]
  if (!seg) return
  let acc = 0
  for (let index = seg.from; index < seg.to; index += 1) {
    const run = runAt(paragraph, index)
    if (!run) continue
    const length = run.info.text.length
    if (offset > acc && offset < acc + length) {
      const cut = offset - acc
      const head = makeRun(run.node, run.info.rPr, run.info.text.slice(0, cut))
      const tail = makeRun(run.node, run.info.rPr, run.info.text.slice(cut))
      paragraph.children.splice(index, 1, head, tail)
      return
    }
    acc += length
  }
}

/** Child indices of the non-empty runs that lie inside [start, end) once boundaries exist. */
export function runsInRange(paragraph: XmlElement, segment: number, start: number, end: number): number[] {
  const seg = segmentsOf(paragraph)[segment]
  if (!seg) return []
  const found: number[] = []
  let acc = 0
  for (let index = seg.from; index < seg.to; index += 1) {
    const run = runAt(paragraph, index)
    if (!run) continue
    const length = run.info.text.length
    if (length > 0 && acc >= start && acc + length <= end) found.push(index)
    acc += length
  }
  return found
}

/** Isolate [start, end) as whole runs, splitting at the later edge first so earlier indices stay valid. */
export function isolate(paragraph: XmlElement, segment: number, start: number, end: number): number[] {
  splitAt(paragraph, segment, end)
  splitAt(paragraph, segment, start)
  return runsInRange(paragraph, segment, start, end)
}

export function runInfoAt(paragraph: XmlElement, index: number): RunInfo | null {
  return runAt(paragraph, index)?.info ?? null
}

export interface TextMatch {
  segment: number
  start: number
  end: number
}

export function findInParagraph(paragraph: XmlElement, needle: string, matchCase: boolean): TextMatch[] {
  const matches: TextMatch[] = []
  const wanted = matchCase ? needle : needle.toLowerCase()
  segmentsOf(paragraph).forEach((seg, segment) => {
    const haystack = matchCase ? seg.text : seg.text.toLowerCase()
    // Case folding that changes length would misalign offsets; compare exactly instead.
    const source = haystack.length === seg.text.length ? haystack : seg.text
    const target = haystack.length === seg.text.length ? wanted : needle
    let from = 0
    for (;;) {
      const at = source.indexOf(target, from)
      if (at < 0) break
      matches.push({ segment, start: at, end: at + needle.length })
      from = at + Math.max(needle.length, 1)
    }
  })
  return matches
}

/** Paragraphs in document order. Nested paragraphs (text boxes) are not entered. */
export function bodyParagraphs(body: XmlElement): XmlElement[] {
  const found: XmlElement[] = []
  const visit = (node: XmlElement): void => {
    for (const child of node.children) {
      if (!isEl(child)) continue
      if (child.name === 'w:p') found.push(child)
      else visit(child)
    }
  }
  visit(body)
  return found
}

/** Visible text: inserted text counts, deleted text does not. */
export function paragraphText(paragraph: XmlElement): string {
  let text = ''
  const visit = (node: XmlNode): void => {
    if (!isEl(node)) return
    if (node.name === 'w:del' || node.name === 'w:moveFrom' || node.name === 'w:pPr') return
    if (node.name === 'w:t') text += node.children.map((c) => (c.kind === 'text' ? decodeEntities(c.raw) : '')).join('')
    else if (node.name === 'w:tab') text += '\t'
    else if (node.name === 'w:br') text += '\n'
    else node.children.forEach(visit)
  }
  paragraph.children.forEach(visit)
  return text
}
