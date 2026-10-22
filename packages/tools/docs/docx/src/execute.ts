import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { buildDocx } from './create.js'
import { applyOperations } from './edit-ops.js'
import { fromError } from './map-error.js'
import { OpError } from './op-error.js'
import { DocxPackage, MAX_DOCX_BYTES, validateDocx } from './package.js'
import { resolveInside } from './paths.js'
import { readDocx, snapshotOf, type DocxSnapshot } from './read.js'
import { applied, failed, preview } from './result.js'
import type { Block, CreateArgs, EditArgs, UndoArgs } from './schema.js'
import { applyUndo, commitWrite, exists, planUndo, sha256, versionsDirFor } from './versioning.js'

const MAX_IMAGE_BYTES = 10 * 1024 * 1024

const MAGIC: Record<string, readonly number[]> = {
  png: [0x89, 0x50, 0x4e, 0x47],
  jpg: [0xff, 0xd8, 0xff],
  gif: [0x47, 0x49, 0x46, 0x38],
  bmp: [0x42, 0x4d],
}

/** Clock seam so tests get stable timestamps. */
let clock: () => Date = () => new Date()
export function setClock(next: (() => Date) | null): void {
  clock = next ?? (() => new Date())
}

function requireDocx(file: string): void {
  if (path.extname(file).toLowerCase() !== '.docx') throw new OpError('E_DENIED', 'the path must end in .docx')
}

function counts(snapshot: DocxSnapshot): { paragraphs: number; comments: number; tracked_changes: number } {
  return { paragraphs: snapshot.paragraphs.length, comments: snapshot.comments.length, tracked_changes: snapshot.tracked_changes.length }
}

async function loadImages(args: CreateArgs): Promise<Map<number, Uint8Array>> {
  const images = new Map<number, Uint8Array>()
  for (const [index, block] of args.blocks.entries()) {
    if (block.type !== 'image') continue
    let bytes: Uint8Array
    if (block.image_path) {
      const file = await resolveInside(args.roots, block.image_path, 'follow')
      if ((await stat(file)).size > MAX_IMAGE_BYTES) throw new OpError('E_DENIED', 'an image is larger than the size limit')
      bytes = new Uint8Array(await readFile(file))
    } else {
      bytes = new Uint8Array(Buffer.from(block.data_base64 ?? '', 'base64'))
      if (bytes.byteLength > MAX_IMAGE_BYTES) throw new OpError('E_DENIED', 'an image is larger than the size limit')
    }
    const magic = MAGIC[block.format]!
    if (!magic.every((byte, at) => bytes[at] === byte)) throw new OpError('E_UNSUPPORTED', `block ${index + 1} is not a ${block.format} image`)
    images.set(index, bytes)
  }
  return images
}

function describe(block: Block, index: number): { index: number; type: string; detail: string } {
  const detail =
    block.type === 'heading'
      ? `level ${block.level}`
      : block.type === 'list'
        ? `${block.ordered ? 'ordered' : 'bulleted'}, ${block.items.length} items`
        : block.type === 'table'
          ? `${block.rows.length} rows`
          : block.type === 'image'
            ? `${block.format} ${block.width}x${block.height}`
            : ''
  return { index, type: block.type, detail }
}

interface ReadBack {
  snapshot: DocxSnapshot | null
  sha256: string
  same: boolean
}

/** Reads the file back. A different hash is reported with whatever the file now holds, not thrown. */
async function readBack(target: string, expected: Uint8Array): Promise<ReadBack> {
  const onDisk = new Uint8Array(await readFile(target))
  const same = sha256(onDisk) === sha256(expected)
  if (same) {
    await validateDocx(onDisk)
    return { snapshot: await readDocx(onDisk), sha256: sha256(onDisk), same }
  }
  const snapshot = await readDocx(onDisk).catch(() => null)
  return { snapshot, sha256: sha256(onDisk), same }
}

function notConfirmed(before: unknown, target: string, actual: ReadBack): ToolResultBody {
  return {
    ...failed(false, 'E_PARTIAL', 'the file system did not confirm the change', before),
    after: { path: target, sha256: actual.sha256, ...(actual.snapshot ? counts(actual.snapshot) : {}) },
  }
}

export async function executeCreate(args: CreateArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
    requireDocx(args.path)
    const target = await resolveInside(args.roots, args.path, 'follow')
    const had = await exists(target)
    const before = { path: target, exists: had }
    if (had && !args.overwrite) {
      return failed(ctx.dryRun, 'E_DENIED', 'the file already exists; set overwrite to replace it after a versioned backup', before)
    }
    const versionsDir = await versionsDirFor(args.roots, target, args.backup_dir)
    const bytes = await buildDocx(args.blocks, args.title, await loadImages(args))
    // Prove it re-opens before anything touches the disk.
    await validateDocx(bytes)
    const planned = {
      planned_changes: args.blocks.map(describe),
      backup_of_existing: had,
      bytes: bytes.byteLength,
    }
    if (ctx.dryRun) return preview(before, planned)

    const committed = await commitWrite(target, bytes, versionsDir)
    const actual = await readBack(target, bytes)
    if (!actual.same || !actual.snapshot) return notConfirmed(before, target, actual)
    const snapshot = actual.snapshot
    return applied(before, { path: target, sha256: sha256(bytes), backup_path: committed.backup, ...planned, ...counts(snapshot) }, committed.handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}

export async function executeEdit(args: EditArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
    requireDocx(args.path)
    const source = await resolveInside(args.roots, args.path, 'follow')
    if (!(await exists(source))) return failed(ctx.dryRun, 'E_DENIED', 'path does not exist')
    let target = source
    if (args.output_path !== undefined) {
      requireDocx(args.output_path)
      target = await resolveInside(args.roots, args.output_path, 'follow')
    }
    const versionsDir = await versionsDirFor(args.roots, target, args.backup_dir)
    if ((await stat(source)).size > MAX_DOCX_BYTES) return failed(ctx.dryRun, 'E_DENIED', 'the document is larger than the size limit')
    const pkg = await DocxPackage.open(new Uint8Array(await readFile(source)))
    const beforeSnapshot = snapshotOf(pkg)
    const before = { path: source, ...counts(beforeSnapshot) }

    const changes = await applyOperations(pkg, args.operations, clock)
    const bytes = await pkg.save()
    await validateDocx(bytes)
    const edited = await readDocx(bytes)
    const planned = {
      output_path: target,
      in_place: target === source,
      changes,
      backup_of_existing: await exists(target),
      ...counts(edited),
    }
    if (ctx.dryRun) return preview(before, planned)

    const committed = await commitWrite(target, bytes, versionsDir)
    const actual = await readBack(target, bytes)
    if (!actual.same || !actual.snapshot) return notConfirmed(before, target, actual)
    const confirmed = actual.snapshot
    if (JSON.stringify(confirmed.paragraphs) !== JSON.stringify(edited.paragraphs)) {
      return notConfirmed(before, target, actual)
    }
    return applied(before, { ...planned, sha256: sha256(bytes), backup_path: committed.backup, ...counts(confirmed) }, committed.handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}

export async function executeUndo(args: UndoArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
    const versionsDir = await resolveInside(args.roots, args.backup_dir, 'follow')
    const plan = await planUndo(args.roots, versionsDir, args.undo_handle)
    const summary = { path: plan.path, action: plan.restores ? 'restore the previous version' : 'remove the created file (a copy is kept)' }
    if (ctx.dryRun) return preview({ path: plan.path }, summary)
    const done = await applyUndo(args.roots, versionsDir, args.undo_handle)
    return applied({ path: plan.path }, { ...summary, kept_copy: done.kept }, args.undo_handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}
