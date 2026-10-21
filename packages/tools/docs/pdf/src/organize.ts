import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { PDFDocument, degrees } from 'pdf-lib'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { loadPdf, okResult, parsePdf, removeAll, resolveOutput, writeNew } from './io.js'
import { OpError } from './op-error.js'
import { resolveInside } from './paths.js'
import { expandRanges } from './ranges.js'
import { failed } from './result.js'
import type { OrganizeArgs } from './schema.js'

function pagesOrDeny(ranges: Parameters<typeof expandRanges>[0], count: number): number[] {
  const pages = expandRanges(ranges, count)
  if (!pages) throw new OpError('E_DENIED', 'a page range is past the end of the document')
  return pages
}

async function pick(source: PDFDocument, pages: readonly number[]): Promise<Uint8Array> {
  const out = await PDFDocument.create()
  const copied = await out.copyPages(source, pages.map((page) => page - 1))
  for (const page of copied) out.addPage(page)
  return out.save()
}

export async function executeOrganize(args: OrganizeArgs, ctx: ToolContext): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
  let outputs: { file: string; bytes: Uint8Array; pages: number }[] = []
  let before: unknown
  let sourceFiles: string[] = []

  switch (args.action) {
    case 'merge': {
      const merged = await PDFDocument.create()
      const counts: number[] = []
      for (const candidate of args.paths) {
        const { file, doc } = await loadPdf(args.roots, candidate)
        sourceFiles.push(file)
        counts.push(doc.getPageCount())
        for (const page of await merged.copyPages(doc, doc.getPageIndices())) merged.addPage(page)
      }
      const file = await resolveOutput(args.roots, args.output)
      if (sourceFiles.includes(file)) throw new OpError('E_DENIED', 'the destination already exists')
      outputs = [{ file, bytes: await merged.save(), pages: merged.getPageCount() }]
      before = { sources: sourceFiles.length, pages_per_source: counts }
      break
    }
    case 'split': {
      const { file: src, doc } = await loadPdf(args.roots, args.path)
      const dir = await resolveInside(args.roots, args.output_dir, 'follow')
      before = { pages: doc.getPageCount() }
      let index = 0
      for (const range of args.ranges) {
        const pages = pagesOrDeny([range], doc.getPageCount())
        index += 1
        const file = await resolveOutput(args.roots, path.join(dir, `${args.output_prefix}-${index}.pdf`))
        outputs.push({ file, bytes: await pick(doc, pages), pages: pages.length })
      }
      sourceFiles = [src]
      break
    }
    case 'rotate': {
      const { file: src, doc } = await loadPdf(args.roots, args.path)
      const count = doc.getPageCount()
      const pages = args.pages ? pagesOrDeny(args.pages, count) : doc.getPageIndices().map((i) => i + 1)
      before = { pages: count, rotation: pages.map((p) => ({ page: p, angle: doc.getPage(p - 1).getRotation().angle })) }
      for (const page of new Set(pages)) {
        const target = doc.getPage(page - 1)
        target.setRotation(degrees((((target.getRotation().angle + args.degrees) % 360) + 360) % 360))
      }
      const file = await resolveOutput(args.roots, args.output)
      outputs = [{ file, bytes: await doc.save(), pages: count }]
      sourceFiles = [src]
      break
    }
    case 'delete': {
      const { file: src, doc } = await loadPdf(args.roots, args.path)
      const count = doc.getPageCount()
      const doomed = new Set(pagesOrDeny(args.pages, count))
      if (doomed.size >= count) throw new OpError('E_DENIED', 'deleting every page would leave an empty document')
      before = { pages: count }
      const keep = doc.getPageIndices().map((i) => i + 1).filter((p) => !doomed.has(p))
      const file = await resolveOutput(args.roots, args.output)
      outputs = [{ file, bytes: await pick(doc, keep), pages: keep.length }]
      sourceFiles = [src]
      break
    }
    case 'reorder': {
      const { file: src, doc } = await loadPdf(args.roots, args.path)
      const count = doc.getPageCount()
      const sorted = [...args.order].sort((a, b) => a - b)
      const permutation = sorted.length === count && sorted.every((value, i) => value === i + 1)
      if (!permutation) throw new OpError('E_DENIED', 'order must list every page exactly once')
      before = { pages: count }
      const file = await resolveOutput(args.roots, args.output)
      outputs = [{ file, bytes: await pick(doc, args.order), pages: count }]
      sourceFiles = [src]
      break
    }
  }

  const plan = outputs.map((o) => ({ output: path.basename(o.file), pages: o.pages }))
  if (ctx.dryRun) return okResult(true, before, { action: args.action, plan })

  await writeNew(outputs)
  // read-back: every output must re-open with the page count we planned
  try {
    for (const o of outputs) {
      const reread = await parsePdf(await readFile(o.file))
      if (reread.getPageCount() !== o.pages) throw new OpError('E_UNSUPPORTED', 'the written PDF did not match the plan')
    }
  } catch (error) {
    await removeAll(outputs.map((o) => o.file))
    throw error
  }
  return okResult(false, before, {
    action: args.action,
    outputs: outputs.map((o) => ({ file: o.file, pages: o.pages })),
  })
}
