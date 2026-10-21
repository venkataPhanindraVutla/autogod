import { lstat, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { copyPath, isMissing, movePath, readMode, writeBackup } from './fs-ops.js'
import { backupPath, loadJournal, newHandle, restoreJournal, saveJournal, type JournalItem } from './journal.js'
import { fromError } from './map-error.js'
import { OpError } from './op-error.js'
import { contained, resolveInside } from './paths.js'
import { applied, failed, partial, preview, unchanged } from './result.js'
import type { CrudArgs } from './schema.js'

function deadline(dryRun: boolean): ToolResultBody {
  return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
}

function targetsOf(args: CrudArgs): string[] {
  if (args.paths && args.paths.length > 0) return args.paths
  if (args.path) return [args.path]
  return []
}

async function parentReady(file: string): Promise<void> {
  try {
    const stats = await lstat(path.dirname(file))
    if (!stats.isDirectory()) throw new OpError('E_DENIED', 'path does not exist')
  } catch (error) {
    if (error instanceof OpError) throw error
    if (isMissing(error)) throw new OpError('E_DENIED', 'path does not exist')
    throw error
  }
}

async function absent(file: string): Promise<void> {
  try {
    await lstat(file)
  } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  throw new OpError('E_DENIED', 'the destination already exists')
}

async function duplicateName(directory: string, base: string): Promise<string> {
  const ext = path.extname(base)
  const stem = base.slice(0, base.length - ext.length)
  for (let index = 1; index < 1000; index += 1) {
    const name = index === 1 ? `${stem} copy${ext}` : `${stem} copy ${index}${ext}`
    try {
      await lstat(path.join(directory, name))
    } catch (error) {
      if (isMissing(error)) return name
      throw error
    }
  }
  throw new OpError('E_DENIED', 'a duplicate name could not be chosen')
}

async function createdDirs(dir: string): Promise<string[]> {
  const missing: string[] = []
  let cursor = dir
  while (true) {
    try {
      const stats = await lstat(cursor)
      if (!stats.isDirectory()) throw new OpError('E_DENIED', 'the destination already exists')
      break
    } catch (error) {
      if (error instanceof OpError) throw error
      if (!isMissing(error)) throw error
      missing.push(cursor)
      const parent = path.dirname(cursor)
      if (parent === cursor) break
      cursor = parent
    }
  }
  return missing.reverse()
}

export async function executeCrud(args: CrudArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return deadline(ctx.dryRun)
    if (args.action === 'undo') return await undoCrud(args, ctx)
    if (args.action === 'read') return await readCrud(args, ctx)
    if (!args.journal_dir) return failed(ctx.dryRun, 'E_DENIED', 'a journal directory is required')
    const journalDir = await resolveInside(args.roots, args.journal_dir, 'follow')
    if (args.action === 'mkdir') return await makeDir(args, ctx, journalDir)
    if (args.action === 'write') return await writeCrud(args, ctx, journalDir)
    if (args.action === 'trash') return await trashCrud(args, ctx, journalDir)
    if (args.action === 'copy' || args.action === 'duplicate') return await copyCrud(args, ctx, journalDir)
    if (args.action === 'move' || args.action === 'rename') return await moveCrud(args, ctx, journalDir)
    return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the file system cannot do that')
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}

async function undoCrud(args: CrudArgs, ctx: ToolContext): Promise<ToolResultBody> {
  if (!args.undo_handle || !args.journal_dir) return failed(ctx.dryRun, 'E_DENIED', 'undo requires a handle and a journal directory')
  const journalDir = await resolveInside(args.roots, args.journal_dir, 'follow')
  const journal = await loadJournal(journalDir, args.undo_handle, args.roots)
  if (journal.kind !== 'crud') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
  if (journal.consumed) return failed(ctx.dryRun, 'E_DENIED', 'undo was already applied')
  const plan = journal.items.map((item) => item.op)
  if (ctx.dryRun) return preview({ undo_handle: journal.id }, { plan })
  await restoreJournal(journalDir, journal, args.roots, ctx.signal)
  return applied({ undo_handle: journal.id }, { plan }, journal.id)
}

async function readCrud(args: CrudArgs, ctx: ToolContext): Promise<ToolResultBody> {
  const target = targetsOf(args)
  if (target.length !== 1) return failed(ctx.dryRun, 'E_DENIED', 'read requires one path')
  const file = await resolveInside(args.roots, target[0]!, 'follow')
  const stats = await lstat(file)
  const body: { path: string; size: number; mtime: string; directory: boolean; content?: string } = {
    path: file,
    size: stats.size,
    mtime: new Date(stats.mtimeMs).toISOString(),
    directory: stats.isDirectory(),
  }
  if (args.include_body) {
    if (stats.isDirectory()) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'a directory has no file body')
    const bytes = await readFile(file)
    try {
      body.content = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the file is not utf-8 text')
    }
  }
  return {
    ok: true,
    dry_run: ctx.dryRun,
    before: null,
    after: body,
    undo_handle: null,
    undo_unavailable_reason: 'a read changes nothing',
  }
}

async function makeDir(args: CrudArgs, ctx: ToolContext, journalDir: string): Promise<ToolResultBody> {
  if (!args.path) return failed(ctx.dryRun, 'E_DENIED', 'mkdir requires a path')
  const dir = await resolveInside(args.roots, args.path, 'follow')
  const creating = await createdDirs(dir)
  if (creating.length === 0) return unchanged(ctx.dryRun, { path: dir }, 'the directory already exists')
  if (!args.recursive && creating.length > 1) return failed(ctx.dryRun, 'E_DENIED', 'path does not exist')
  if (ctx.dryRun) return preview({ path: dir, exists: false }, { path: dir, exists: true })
  if (args.recursive) await mkdir(dir, { recursive: true })
  else await mkdir(dir)
  const handle = newHandle()
  await saveJournal(journalDir, {
    id: handle,
    kind: 'crud',
    consumed: false,
    items: creating.map((item) => ({ op: 'mkdir', path: item })),
  })
  return applied({ path: dir, exists: false }, { path: dir, exists: true }, handle)
}

async function writeCrud(args: CrudArgs, ctx: ToolContext, journalDir: string): Promise<ToolResultBody> {
  if (!args.path || args.content === undefined) return failed(ctx.dryRun, 'E_DENIED', 'write requires a path and content')
  const file = await resolveInside(args.roots, args.path, 'follow')
  await parentReady(file)
  let existed = true
  try {
    await lstat(file)
  } catch (error) {
    if (!isMissing(error)) throw error
    existed = false
  }
  const before = { path: file, existed }
  const after = { path: file, bytes: args.content.length }
  if (ctx.dryRun) return preview(before, after)
  const handle = newHandle()
  let backup: string | null = null
  let mode: number | null = null
  if (existed) {
    mode = await readMode(file)
    backup = backupPath(journalDir, handle)
    await writeBackup(backup, file)
  }
  await writeFile(file, args.content, { encoding: 'utf8' })
  const item: JournalItem = { op: 'write', path: file, existed, backup, mode }
  await saveJournal(journalDir, { id: handle, kind: 'crud', consumed: false, items: [item] })
  return applied(before, after, handle)
}

async function trashCrud(args: CrudArgs, ctx: ToolContext, journalDir: string): Promise<ToolResultBody> {
  if (!args.trash_dir) return failed(ctx.dryRun, 'E_DENIED', 'trash requires a trash directory')
  const listed = targetsOf(args)
  if (listed.length === 0) return failed(ctx.dryRun, 'E_DENIED', 'trash requires a path')
  const trashDir = await resolveInside(args.roots, args.trash_dir, 'follow')
  const grant = await Promise.all(args.roots.map((root) => realpath(root)))
  const sources = await Promise.all(listed.map((candidate) => resolveInside(args.roots, candidate, 'entry')))
  for (const source of sources) {
    if (grant.includes(source)) return failed(ctx.dryRun, 'E_DENIED', 'a granted root cannot be trashed')
    if (contained(source, trashDir) || contained(source, journalDir)) {
      return failed(ctx.dryRun, 'E_DENIED', 'the trash directory is inside the path')
    }
  }
  const handle = newHandle()
  const plan = sources.map((source) => ({
    from: path.basename(source),
    to: `${handle}-${path.basename(source)}`,
    source,
    trashed: path.join(trashDir, `${handle}-${path.basename(source)}`),
  }))
  const before = { names: plan.map((item) => item.from) }
  const after = { plan: plan.map((item) => ({ from: item.from, to: item.to })) }
  if (ctx.dryRun) return preview(before, after)
  for (const item of plan) await absent(item.trashed)
  for (const item of plan) {
    try {
      await lstat(item.source)
    } catch (error) {
      if (isMissing(error)) return failed(ctx.dryRun, 'E_DENIED', 'path does not exist')
      throw error
    }
  }
  const moved: { original: string; trashed: string }[] = []
  try {
    for (const item of plan) {
      await rename(item.source, item.trashed)
      moved.push({ original: item.source, trashed: item.trashed })
    }
  } catch (error) {
    if (moved.length === 0) throw error
    await saveJournal(journalDir, {
      id: handle,
      kind: 'crud',
      consumed: false,
      items: moved.map((item) => ({ op: 'trash', original: item.original, trashed: item.trashed })),
    })
    return partial(before, { plan: moved.map((item) => ({ from: path.basename(item.original), to: path.basename(item.trashed) })) }, handle, 'a batch stopped after moving some files to trash')
  }
  await saveJournal(journalDir, {
    id: handle,
    kind: 'crud',
    consumed: false,
    items: plan.map((item) => ({ op: 'trash', original: item.source, trashed: item.trashed })),
  })
  return applied(before, after, handle)
}

async function copyCrud(args: CrudArgs, ctx: ToolContext, journalDir: string): Promise<ToolResultBody> {
  if (!args.path) return failed(ctx.dryRun, 'E_DENIED', 'copy requires a path')
  const source = await resolveInside(args.roots, args.path, 'follow')
  let destination: string
  if (args.action === 'duplicate' && !args.destination) {
    destination = path.join(path.dirname(source), await duplicateName(path.dirname(source), path.basename(source)))
    destination = await resolveInside(args.roots, destination, 'follow')
  } else {
    if (!args.destination) return failed(ctx.dryRun, 'E_DENIED', 'copy requires a destination')
    destination = await resolveInside(args.roots, args.destination, 'follow')
  }
  await parentReady(destination)
  await absent(destination)
  const before = { from: path.basename(source), to: path.basename(destination) }
  if (ctx.dryRun) return preview(before, before)
  await copyPath(source, destination)
  const handle = newHandle()
  await saveJournal(journalDir, {
    id: handle,
    kind: 'crud',
    consumed: false,
    items: [{ op: 'create', path: destination }],
  })
  return applied(before, before, handle)
}

async function moveCrud(args: CrudArgs, ctx: ToolContext, journalDir: string): Promise<ToolResultBody> {
  if (!args.path || !args.destination) return failed(ctx.dryRun, 'E_DENIED', 'move requires a path and a destination')
  const source = await resolveInside(args.roots, args.path, 'entry')
  const destination = await resolveInside(args.roots, args.destination, 'entry')
  await parentReady(destination)
  await absent(destination)
  const before = { from: path.basename(source), to: path.basename(destination) }
  if (ctx.dryRun) return preview(before, before)
  await movePath(source, destination)
  const handle = newHandle()
  await saveJournal(journalDir, {
    id: handle,
    kind: 'crud',
    consumed: false,
    items: [{ op: 'move', from: source, to: destination }],
  })
  return applied(before, before, handle)
}
