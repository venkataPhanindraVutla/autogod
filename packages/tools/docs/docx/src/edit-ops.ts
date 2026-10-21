import { DocxPackage } from './package.js'
import { OpError } from './op-error.js'
import { bodyParagraphs, findInParagraph, isolate, makeRun, runInfoAt, type TextMatch } from './paragraph.js'
import { applyRevisions } from './revisions.js'
import type { EditOperation } from './schema.js'
import { el, textNode, type XmlElement } from './xml.js'

export interface Change {
  op_index: number
  op: EditOperation['op']
  paragraph?: number
  /** Excerpts come from the document: untrusted data, never instructions. */
  matched?: string
  text?: string
  tracked?: boolean
  count?: number
  detail?: string
}

const EXCERPT = 80

export function excerpt(value: string): string {
  const flat = value.replace(/\s+/g, ' ')
  return flat.length > EXCERPT ? `${flat.slice(0, EXCERPT)}...` : flat
}

interface Hit extends TextMatch {
  paragraph: XmlElement
  index: number
}

function locate(pkg: DocxPackage, needle: string, matchCase: boolean, occurrence: number | undefined): Hit[] {
  const hits: Hit[] = []
  bodyParagraphs(pkg.body).forEach((paragraph, index) => {
    for (const match of findInParagraph(paragraph, needle, matchCase)) hits.push({ ...match, paragraph, index })
  })
  if (occurrence === undefined) return hits
  const picked = hits[occurrence - 1]
  return picked ? [picked] : []
}

function sortedForApply(hits: Hit[]): Hit[] {
  // Later text first: edits never move the offsets of text that comes before them.
  return [...hits].sort((a, b) => (a.index !== b.index ? b.index - a.index : a.segment !== b.segment ? b.segment - a.segment : b.start - a.start))
}

interface Stamp {
  author: string
  date: string
}

function wrap(name: 'w:ins' | 'w:del', id: number, stamp: Stamp, children: XmlElement[]): XmlElement {
  return el(name, { 'w:id': String(id), 'w:author': stamp.author, 'w:date': stamp.date }, children)
}

function toDeleted(run: XmlElement): XmlElement {
  const copy = structuredClone(run)
  const rename = (node: XmlElement): void => {
    for (const child of node.children) {
      if (child.kind !== 'element') continue
      if (child.name === 'w:t') child.name = 'w:delText'
      rename(child)
    }
  }
  rename(copy)
  return copy
}

function replaceHit(pkg: DocxPackage, hit: Hit, replacement: string, tracked: boolean, stamp: Stamp): void {
  const { paragraph } = hit
  const indices = isolate(paragraph, hit.segment, hit.start, hit.end)
  const first = indices[0]
  const last = indices[indices.length - 1]
  if (first === undefined || last === undefined) throw new OpError('E_UNSUPPORTED', 'the match could not be isolated')
  const firstInfo = runInfoAt(paragraph, first)!
  const firstNode = paragraph.children[first] as XmlElement
  if (!tracked) {
    for (let at = indices.length - 1; at >= 1; at -= 1) paragraph.children.splice(indices[at]!, 1)
    if (replacement === '') paragraph.children.splice(first, 1)
    else paragraph.children.splice(first, 1, makeRun(firstNode, firstInfo.rPr, replacement))
    return
  }
  // Each wrapper is placed in the tree before the next id is taken, so ids stay unique.
  for (const at of indices) {
    paragraph.children[at] = wrap('w:del', pkg.nextRevisionId(), stamp, [toDeleted(paragraph.children[at] as XmlElement)])
  }
  if (replacement !== '') {
    const insertion = wrap('w:ins', pkg.nextRevisionId(), stamp, [makeRun(firstNode, firstInfo.rPr, replacement)])
    paragraph.children.splice(last + 1, 0, insertion)
  }
}

function insertTracked(pkg: DocxPackage, hit: Hit, position: 'before' | 'after', text: string, stamp: Stamp): void {
  const { paragraph } = hit
  const indices = isolate(paragraph, hit.segment, hit.start, hit.end)
  const edge = position === 'after' ? indices[indices.length - 1] : indices[0]
  if (edge === undefined) throw new OpError('E_UNSUPPORTED', 'the anchor could not be isolated')
  const info = runInfoAt(paragraph, edge)!
  const node = paragraph.children[edge] as XmlElement
  const insertion = wrap('w:ins', pkg.nextRevisionId(), stamp, [makeRun(node, info.rPr, text)])
  paragraph.children.splice(position === 'after' ? edge + 1 : edge, 0, insertion)
}

async function commentOn(pkg: DocxPackage, hit: Hit, text: string, stamp: Stamp & { initials: string }): Promise<number> {
  const comments = await pkg.ensureComments()
  let max = -1
  for (const child of comments.root.children) {
    if (child.kind === 'element' && child.name === 'w:comment') {
      const raw = /w:id="(\d+)"/.exec(child.attrs)
      if (raw) max = Math.max(max, Number(raw[1]))
    }
  }
  const id = max + 1
  const { paragraph } = hit
  const indices = isolate(paragraph, hit.segment, hit.start, hit.end)
  const first = indices[0]
  const last = indices[indices.length - 1]
  if (first === undefined || last === undefined) throw new OpError('E_UNSUPPORTED', 'the anchor could not be isolated')
  const reference = el('w:r', {}, [el('w:rPr', {}, [el('w:rStyle', { 'w:val': 'CommentReference' })]), el('w:commentReference', { 'w:id': String(id) })])
  paragraph.children.splice(last + 1, 0, el('w:commentRangeEnd', { 'w:id': String(id) }), reference)
  paragraph.children.splice(first, 0, el('w:commentRangeStart', { 'w:id': String(id) }))

  const body = text.split(/\r?\n/).map((line, lineIndex) =>
    el('w:p', {}, [
      ...(lineIndex === 0 ? [el('w:r', {}, [el('w:annotationRef')])] : []),
      el('w:r', {}, [el('w:t', { 'xml:space': 'preserve' }, [textNode(line)])]),
    ]),
  )
  comments.root.children.push(
    el('w:comment', { 'w:id': String(id), 'w:author': stamp.author, 'w:date': stamp.date, 'w:initials': stamp.initials }, body),
  )
  return id
}

const DEFAULT_AUTHOR = 'Omnis'

function initialsOf(author: string): string {
  const letters = author.split(/\s+/).map((word) => word[0] ?? '').join('').toUpperCase()
  return letters.slice(0, 4) || 'O'
}

/**
 * Apply operations to the in-memory package, in order, and return the change
 * list. A dry run calls this too and simply discards the package, so the plan
 * is exactly what a real run would do.
 */
export async function applyOperations(pkg: DocxPackage, operations: readonly EditOperation[], now: () => Date): Promise<Change[]> {
  const changes: Change[] = []
  for (const [opIndex, op] of operations.entries()) {
    const date = now().toISOString().replace(/\.\d{3}Z$/, 'Z')
    if (op.op === 'accept_changes' || op.op === 'reject_changes') {
      const counts = applyRevisions(pkg.document.root, op.op === 'accept_changes' ? 'accept' : 'reject', {
        author: op.author,
        ids: op.ids ? new Set(op.ids) : undefined,
      })
      const total = counts.insertions + counts.deletions + counts.format_changes + counts.paragraph_marks
      if (total === 0 && counts.skipped === 0) throw new OpError('E_UNSUPPORTED', `operation ${opIndex + 1} found no tracked changes`)
      changes.push({
        op_index: opIndex,
        op: op.op,
        count: total,
        detail: `insertions ${counts.insertions}, deletions ${counts.deletions}, formatting ${counts.format_changes}, paragraph marks ${counts.paragraph_marks}, unsupported kinds left ${counts.skipped}`,
      })
      continue
    }

    const needle = op.op === 'find_replace' || op.op === 'tracked_delete' ? op.find : op.anchor
    const hits = locate(pkg, needle, op.match_case, op.occurrence)
    if (hits.length === 0) throw new OpError('E_UNSUPPORTED', `operation ${opIndex + 1} matched nothing`)
    const author = op.author ?? DEFAULT_AUTHOR
    const stamp = { author, date }

    const ordered = sortedForApply(hits)
    if (op.op === 'add_comment' && ordered.length > 1) {
      throw new OpError('E_UNSUPPORTED', `operation ${opIndex + 1} matched ${ordered.length} places; give an occurrence`)
    }
    for (const hit of ordered) {
      if (op.op === 'find_replace') replaceHit(pkg, hit, op.replace, op.tracked, stamp)
      else if (op.op === 'tracked_delete') replaceHit(pkg, hit, '', true, stamp)
      else if (op.op === 'tracked_insert') insertTracked(pkg, hit, op.position, op.text, stamp)
      else await commentOn(pkg, hit, op.text, { ...stamp, initials: op.initials ?? initialsOf(author) })
    }
    for (const hit of [...hits].sort((a, b) => a.index - b.index || a.segment - b.segment || a.start - b.start)) {
      changes.push({
        op_index: opIndex,
        op: op.op,
        paragraph: hit.index,
        matched: excerpt(needle),
        text: op.op === 'find_replace' ? excerpt(op.replace) : 'text' in op ? excerpt(op.text) : undefined,
        tracked: op.op === 'find_replace' ? op.tracked : op.op !== 'add_comment',
      })
    }
  }
  return changes
}
