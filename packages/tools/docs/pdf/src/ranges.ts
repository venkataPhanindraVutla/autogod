import { z } from 'zod'

export interface PageRange {
  start: number
  end: number
}

const ITEM = /^(\d{1,5})(?:\s*-\s*(\d{1,5}))?$/

/**
 * Grammar: "1-5, 8, 12-15". Pages are 1-based and each item ascends. Anything
 * else is rejected here so a malformed range never reaches page arithmetic.
 */
export const PageRangesSchema = z
  .string()
  .max(200)
  .transform((text, ctx): PageRange[] => {
    const ranges: PageRange[] = []
    for (const raw of text.split(',')) {
      const match = ITEM.exec(raw.trim())
      if (!match) {
        ctx.addIssue({ code: 'custom', message: 'not a page range list' })
        return z.NEVER
      }
      const start = Number(match[1])
      const end = match[2] === undefined ? start : Number(match[2])
      if (start < 1 || end < start) {
        ctx.addIssue({ code: 'custom', message: 'page ranges are 1-based and ascending' })
        return z.NEVER
      }
      ranges.push({ start, end })
    }
    return ranges
  })

/** Expands to 1-based page numbers in the order written; null when a page is past the end. */
export function expandRanges(ranges: readonly PageRange[], pageCount: number): number[] | null {
  const pages: number[] = []
  for (const range of ranges) {
    if (range.end > pageCount) return null
    for (let page = range.start; page <= range.end; page += 1) pages.push(page)
  }
  return pages
}
