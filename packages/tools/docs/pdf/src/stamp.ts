import { readFile } from 'node:fs/promises'
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { loadPdf, okResult, parsePdf, removeAll, resolveOutput, writeNew } from './io.js'
import { OpError } from './op-error.js'
import { resolveInside } from './paths.js'
import { failed } from './result.js'
import type { StampArgs } from './schema.js'

/** The label the product must show with every stamp (ARCHITECTURE 7.5). */
export const STAMP_NOTICE =
  'This is a visual stamp only. It is not a cryptographic digital signature and is not legally binding as one.'

const PNG = [0x89, 0x50, 0x4e, 0x47]
const JPG = [0xff, 0xd8, 0xff]

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  return magic.every((value, i) => bytes[i] === value)
}

export async function executeStamp(args: StampArgs, ctx: ToolContext): Promise<ToolResultBody> {
  if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
  const { doc } = await loadPdf(args.roots, args.path)
  const count = doc.getPageCount()
  if (args.page > count) throw new OpError('E_DENIED', 'the page is past the end of the document')
  const page = doc.getPage(args.page - 1)
  const { width: pageW, height: pageH } = page.getSize()

  let boxW: number
  let boxH: number
  let draw: () => Promise<void>
  if (args.stamp.kind === 'text') {
    const stamp = args.stamp
    const size = stamp.size ?? 12
    const font = await doc.embedFont(StandardFonts.Helvetica)
    boxW = font.widthOfTextAtSize(stamp.text, size)
    boxH = font.heightAtSize(size)
    draw = async () => {
      page.drawText(stamp.text, { x: args.x, y: args.y, size, font, color: rgb(0, 0, 0) })
    }
  } else {
    const stamp = args.stamp
    const bytes = await readFile(await resolveInside(args.roots, stamp.image_path, 'follow'))
    let image
    try {
      if (startsWith(bytes, PNG)) image = await doc.embedPng(bytes)
      else if (startsWith(bytes, JPG)) image = await doc.embedJpg(bytes)
    } catch {
      image = undefined
    }
    if (!image) throw new OpError('E_UNSUPPORTED', 'the signature image is not a readable PNG or JPEG')
    boxW = stamp.width
    boxH = stamp.height ?? (stamp.width * image.height) / image.width
    const embedded = image
    draw = async () => {
      page.drawImage(embedded, { x: args.x, y: args.y, width: boxW, height: boxH })
    }
  }
  if (args.x + boxW > pageW || args.y + boxH > pageH) {
    throw new OpError('E_DENIED', 'the stamp would extend past the page edge')
  }

  const file = await resolveOutput(args.roots, args.output)
  const placement = { page: args.page, x: args.x, y: args.y, width: boxW, height: boxH, kind: args.stamp.kind }
  const label = { signature_type: 'visual_stamp', cryptographic: false, notice: STAMP_NOTICE }
  if (ctx.dryRun) return okResult(true, { pages: count }, { plan: placement, ...label })

  await draw()
  await writeNew([{ file, bytes: await doc.save() }])
  try {
    const reread: PDFDocument = await parsePdf(await readFile(file))
    if (reread.getPageCount() !== count) throw new OpError('E_UNSUPPORTED', 'the written PDF did not match the source')
  } catch (error) {
    await removeAll([file])
    throw error
  }
  return okResult(false, { pages: count }, { output: file, placement, ...label })
}
