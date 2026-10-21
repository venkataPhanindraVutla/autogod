import {
  AlignmentType,
  Document,
  HeadingLevel,
  ImageRun,
  LevelFormat,
  Packer,
  PageBreak,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx'
import type { Block } from './schema.js'

const HEADINGS = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3, HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6] as const

type Child = Paragraph | Table

function numberingLevel(format: (typeof LevelFormat)[keyof typeof LevelFormat], text: string) {
  return { level: 0, format, text, alignment: AlignmentType.LEFT }
}

/** Images arrive already loaded: the executor confines the path, this stays pure. */
export async function buildDocx(blocks: readonly Block[], title: string | undefined, images: ReadonlyMap<number, Uint8Array>): Promise<Uint8Array> {
  const children: Child[] = []
  const numbering: { reference: string; levels: ReturnType<typeof numberingLevel>[] }[] = [
    { reference: 'omnis-bullets', levels: [numberingLevel(LevelFormat.BULLET, '•')] },
  ]
  if (title) children.push(new Paragraph({ heading: HeadingLevel.TITLE, children: [new TextRun(title)] }))

  blocks.forEach((block, index) => {
    switch (block.type) {
      case 'heading':
        children.push(new Paragraph({ heading: HEADINGS[block.level - 1]!, children: [new TextRun(block.text)] }))
        break
      case 'paragraph':
        children.push(
          new Paragraph({
            children: block.runs
              ? block.runs.map((run) => new TextRun({ text: run.text, bold: run.bold, italics: run.italic, underline: run.underline ? {} : undefined }))
              : [new TextRun(block.text ?? '')],
          }),
        )
        break
      case 'list': {
        // A fresh numbering instance per ordered list so each one restarts at 1.
        const reference = block.ordered ? `omnis-ordered-${index}` : 'omnis-bullets'
        if (block.ordered) numbering.push({ reference, levels: [numberingLevel(LevelFormat.DECIMAL, '%1.')] })
        for (const item of block.items) {
          children.push(new Paragraph({ numbering: { reference, level: 0 }, children: [new TextRun(item)] }))
        }
        break
      }
      case 'table': {
        const header = block.header ?? true
        children.push(
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: block.rows.map(
              (row, rowIndex) =>
                new TableRow({
                  tableHeader: header && rowIndex === 0,
                  children: row.map(
                    (cell) =>
                      new TableCell({
                        children: [new Paragraph({ children: [new TextRun({ text: cell, bold: header && rowIndex === 0 })] })],
                      }),
                  ),
                }),
            ),
          }),
        )
        break
      }
      case 'image': {
        const data = images.get(index)
        if (!data) throw new Error('image-missing')
        children.push(
          new Paragraph({
            children: [
              new ImageRun({
                type: block.format,
                data,
                transformation: { width: block.width, height: block.height },
                altText: { name: `image-${index}`, description: block.alt ?? '', title: block.alt ?? '' },
              }),
            ],
          }),
        )
        break
      }
      case 'page_break':
        children.push(new Paragraph({ children: [new PageBreak()] }))
        break
    }
  })

  const doc = new Document({
    ...(title ? { title } : {}),
    creator: 'Omnis',
    numbering: { config: numbering },
    sections: [{ children }],
  })
  return new Uint8Array(await Packer.toBuffer(doc))
}
