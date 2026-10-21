import { attr, childEls, isEl, type XmlElement, type XmlNode } from './xml.js'

export interface RevisionFilter {
  author?: string | undefined
  ids?: ReadonlySet<number> | undefined
}

export interface RevisionCounts {
  insertions: number
  deletions: number
  format_changes: number
  paragraph_marks: number
  /** Kinds this engine does not resolve (moves, table-cell revisions). They are left in place and reported. */
  skipped: number
}

const UNSUPPORTED = new Set(['w:moveFrom', 'w:moveTo', 'w:cellIns', 'w:cellDel', 'w:cellMerge', 'w:numberingChange'])

function selected(element: XmlElement, filter: RevisionFilter): boolean {
  if (filter.author !== undefined && attr(element, 'w:author') !== filter.author) return false
  if (filter.ids) {
    const id = Number(attr(element, 'w:id'))
    if (!filter.ids.has(id)) return false
  }
  return true
}

function restoreDeletedText(node: XmlNode): void {
  if (!isEl(node)) return
  if (node.name === 'w:delText') node.name = 'w:t'
  node.children.forEach(restoreDeletedText)
}

function resolvePropertyChange(parent: XmlElement, change: XmlElement, mode: 'accept' | 'reject'): void {
  const index = parent.children.indexOf(change)
  parent.children.splice(index, 1)
  if (mode === 'accept') return
  // Reject: the old properties live inside the change element.
  const old = childEls(change).find((child) => child.name === parent.name)
  if (!old) return
  const keep = parent.name === 'w:pPr' ? childEls(parent).filter((c) => c.name === 'w:rPr' || c.name === 'w:sectPr') : []
  parent.children = [...old.children, ...keep]
}

function mergeIntoNext(container: XmlElement, paragraph: XmlElement): boolean {
  const index = container.children.indexOf(paragraph)
  const next = container.children.slice(index + 1).find((child) => isEl(child))
  if (!isEl(next, 'w:p')) return false
  const moved = paragraph.children.filter((child) => !(isEl(child) && child.name === 'w:pPr'))
  const hasProps = isEl(next.children[0], 'w:pPr')
  next.children.splice(hasProps ? 1 : 0, 0, ...moved)
  container.children.splice(index, 1)
  return true
}

function paragraphMark(paragraph: XmlElement): { holder: XmlElement; mark: XmlElement } | null {
  const pPr = childEls(paragraph, 'w:pPr')[0]
  const rPr = pPr ? childEls(pPr, 'w:rPr')[0] : undefined
  if (!rPr) return null
  const mark = childEls(rPr).find((child) => child.name === 'w:ins' || child.name === 'w:del')
  return mark ? { holder: rPr, mark } : null
}

/**
 * Accept or reject tracked changes under `root`, depth first so a deletion
 * nested in an insertion resolves before the insertion does.
 */
export function applyRevisions(root: XmlElement, mode: 'accept' | 'reject', filter: RevisionFilter): RevisionCounts {
  const counts: RevisionCounts = { insertions: 0, deletions: 0, format_changes: 0, paragraph_marks: 0, skipped: 0 }

  const visit = (parent: XmlElement): void => {
    for (const child of [...parent.children]) {
      if (!isEl(child)) continue
      visit(child)
      if (UNSUPPORTED.has(child.name)) {
        counts.skipped += 1
        continue
      }
      if (child.name.endsWith('PrChange') && selected(child, filter)) {
        counts.format_changes += 1
        resolvePropertyChange(parent, child, mode)
        continue
      }
      if ((child.name === 'w:ins' || child.name === 'w:del') && parent.name !== 'w:rPr' && parent.name !== 'w:trPr') {
        if (!selected(child, filter)) continue
        const at = parent.children.indexOf(child)
        const keep = child.name === 'w:ins' ? mode === 'accept' : mode === 'reject'
        if (child.name === 'w:ins') counts.insertions += 1
        else counts.deletions += 1
        if (keep) {
          if (child.name === 'w:del') restoreDeletedText(child)
          parent.children.splice(at, 1, ...child.children)
        } else parent.children.splice(at, 1)
      }
    }
    // Paragraph marks last, once the paragraph's own runs are settled.
    for (const child of [...parent.children]) {
      if (!isEl(child, 'w:p')) continue
      const found = paragraphMark(child)
      if (!found || !selected(found.mark, filter)) continue
      const markWasInserted = found.mark.name === 'w:ins'
      const survives = markWasInserted ? mode === 'accept' : mode === 'reject'
      if (survives) {
        found.holder.children.splice(found.holder.children.indexOf(found.mark), 1)
        counts.paragraph_marks += 1
      } else if (mergeIntoNext(parent, child)) {
        counts.paragraph_marks += 1
      } else {
        counts.skipped += 1
      }
    }
  }
  visit(root)
  return counts
}
