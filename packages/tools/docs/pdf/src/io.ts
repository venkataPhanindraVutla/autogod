import { lstat, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { PDFDocument } from 'pdf-lib'
import { OpError } from './op-error.js'
import { resolveInside } from './paths.js'
import type { ToolResultBody } from '@omnis/shared'

export const NO_UNDO =
  'the source file is untouched and the result is a new file; delete the output file to revert'

export interface LoadedPdf {
  file: string
  doc: PDFDocument
}

export async function loadPdf(roots: readonly string[], candidate: string): Promise<LoadedPdf> {
  const file = await resolveInside(roots, candidate, 'follow')
  return { file, doc: await parsePdf(await readFile(file)) }
}

export async function parsePdf(bytes: Uint8Array): Promise<PDFDocument> {
  try {
    return await PDFDocument.load(bytes)
  } catch (error) {
    if (error instanceof Error && error.constructor.name === 'EncryptedPDFError') {
      throw new OpError('E_UNSUPPORTED', 'encrypted PDFs are not supported')
    }
    throw new OpError('E_UNSUPPORTED', 'the file is not a readable PDF')
  }
}

/** Outputs are always new files, so the source can never be overwritten. */
export async function resolveOutput(roots: readonly string[], candidate: string): Promise<string> {
  if (!candidate.toLowerCase().endsWith('.pdf')) {
    throw new OpError('E_DENIED', 'the output must be a .pdf file')
  }
  const file = await resolveInside(roots, candidate, 'follow')
  try {
    await lstat(file)
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT') return file
    throw error
  }
  throw new OpError('E_DENIED', 'the destination already exists')
}

export async function writeNew(files: readonly { file: string; bytes: Uint8Array }[]): Promise<void> {
  const written: string[] = []
  try {
    for (const item of files) {
      await writeFile(item.file, item.bytes, { flag: 'wx' })
      written.push(item.file)
    }
  } catch (error) {
    await Promise.all(written.map((file) => rm(file, { force: true })))
    throw error
  }
}

export async function removeAll(files: readonly string[]): Promise<void> {
  await Promise.all(files.map((file) => rm(file, { force: true })))
}

export function okResult(dryRun: boolean, before: unknown, after: unknown): ToolResultBody {
  return { ok: true, dry_run: dryRun, before, after, undo_handle: null, undo_unavailable_reason: dryRun ? 'dry run applies nothing' : NO_UNDO }
}

export function baseName(file: string): string {
  return path.basename(file)
}
