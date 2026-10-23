import path from 'node:path'
import type { ErrorCode } from '../../../../capability-spec/src/index.js'
import type { DocFormat } from './schema.js'

export const FIDELITY_FIXTURES = [
  { name: 'docx-to-pdf', from: 'docx', to: 'pdf', engine: 'libreoffice', rung: 'T2' },
  { name: 'markdown-to-pdf', from: 'md', to: 'pdf', engine: 'pandoc', rung: 'T0' },
  { name: 'html-to-pdf', from: 'html', to: 'pdf', engine: 'pandoc', rung: 'T0' },
  { name: 'txt-to-docx', from: 'txt', to: 'docx', engine: 'pandoc', rung: 'T0' },
  { name: 'markdown-to-docx', from: 'md', to: 'docx', engine: 'pandoc', rung: 'T0' },
  { name: 'html-to-docx', from: 'html', to: 'docx', engine: 'pandoc', rung: 'T0' },
  { name: 'markdown-to-html', from: 'md', to: 'html', engine: 'pandoc', rung: 'T0' },
  { name: 'html-to-markdown', from: 'html', to: 'md', engine: 'pandoc', rung: 'T0' },
  // Text only: pandoc's docx reader keeps headings, lists and tables but not styles, which markdown has no place for.
  { name: 'docx-to-markdown', from: 'docx', to: 'md', engine: 'pandoc', rung: 'T0' },
] as const

export type FidelityFixture = (typeof FIDELITY_FIXTURES)[number]

/**
 * Pandoc has a `plain` writer but no `plain` reader (exit 21, T-406). Text is read as CommonMark with every line
 * break kept, so its lines survive; a line that looks like markdown (`# `, `* `) is read as markdown.
 */
const PANDOC_READER: Record<Exclude<DocFormat, 'pdf'>, string> = {
  md: 'markdown',
  html: 'html',
  txt: 'commonmark+hard_line_breaks',
  docx: 'docx',
}

const PANDOC_WRITER: Record<DocFormat, string> = {
  md: 'markdown',
  html: 'html',
  txt: 'plain',
  docx: 'docx',
  pdf: 'pdf',
}

export interface DocPlan {
  engine: 'pandoc' | 'libreoffice'
  command: 'pandoc' | 'soffice'
  rung: 'T0' | 'T2'
  argv: string[]
  output: string
  produced: string
}

export type DocPlanned =
  | { ok: true; plan: DocPlan }
  | { ok: false; code: ErrorCode; explanation: string }

/**
 * DOCX to PDF stays on LibreOffice's Writer PDF filter. Pandoc's docx
 * reader drops styles, tables, and embedded images, so it is not a fallback.
 */
export function planDocument(input: string, output: string, from: DocFormat, to: DocFormat): DocPlanned {
  const fixture = FIDELITY_FIXTURES.find((item) => item.from === from && item.to === to)
  if (!fixture) {
    return { ok: false, code: 'E_UNSUPPORTED', explanation: `conversion from ${from} to ${to} is not supported` }
  }
  if (fixture.engine === 'libreoffice') {
    const outdir = path.dirname(output)
    const produced = path.join(outdir, `${path.basename(input, path.extname(input))}.pdf`)
    return {
      ok: true,
      plan: {
        engine: 'libreoffice',
        command: 'soffice',
        rung: 'T2',
        argv: [
          '--headless',
          '--norestore',
          '--nolockcheck',
          '--convert-to',
          'pdf:writer_pdf_Export',
          '--outdir',
          outdir,
          input,
        ],
        output,
        produced,
      },
    }
  }
  if (from === 'pdf') return { ok: false, code: 'E_UNSUPPORTED', explanation: 'pandoc cannot read pdf' }
  const argv = ['--from', PANDOC_READER[from], '--to', PANDOC_WRITER[to], '--output', output]
  // A whole document, not a fragment: an html file gets its <head>, a pdf its preamble.
  if (to === 'pdf' || to === 'html') argv.push('--standalone')
  argv.push(input)
  return {
    ok: true,
    plan: { engine: 'pandoc', command: 'pandoc', rung: 'T0', argv, output, produced: output },
  }
}
