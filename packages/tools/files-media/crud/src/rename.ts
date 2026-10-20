import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { fromError } from './map-error.js'
import { commitRenames } from './fs-ops.js'
import { loadJournal, markConsumed, newHandle, saveJournal } from './journal.js'
import { planRename, type NamedFile } from './rename-rule.js'
import { resolveInside } from './paths.js'
import { applied, failed, preview, unchanged } from './result.js'
import type { RenameArgs } from './schema.js'

function deadline(dryRun: boolean): ToolResultBody {
  return failed(dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
}

async function listFiles(directory: string): Promise<{ files: NamedFile[]; occupied: Set<string> }> {
  const dirents = await readdir(directory, { withFileTypes: true })
  const occupied = new Set(dirents.map((dirent) => dirent.name))
  const files: NamedFile[] = []
  for (const dirent of dirents) {
    if (!dirent.isFile() && !dirent.isSymbolicLink()) continue
    const absolute = path.join(directory, dirent.name)
    const stats = await lstat(absolute)
    files.push({ name: dirent.name, absolute, size: stats.size, mtimeMs: stats.mtimeMs })
  }
  return { files, occupied }
}

export async function executeRename(args: RenameArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return deadline(ctx.dryRun)
    const directory = await resolveInside(args.roots, args.path, 'entry')
    const journalDir = await resolveInside(args.roots, args.journal_dir, 'follow')
    if (args.undo_handle) {
      const journal = await loadJournal(journalDir, args.undo_handle, args.roots)
      if (journal.kind !== 'rename_batch') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
      if (journal.consumed) return failed(ctx.dryRun, 'E_DENIED', 'undo was already applied')
      const plan = journal.items
        .filter((item) => item.op === 'rename')
        .map((item) => ({ from: path.basename(item.to), to: path.basename(item.from) }))
      if (ctx.dryRun) return preview({ undo_handle: journal.id }, { plan })
      const pairs: { from: string; to: string }[] = []
      for (const item of journal.items) {
        if (item.op !== 'rename') return failed(ctx.dryRun, 'E_DENIED', 'undo data is not valid')
        pairs.push({
          from: await resolveInside(args.roots, item.to, 'entry'),
          to: await resolveInside(args.roots, item.from, 'entry'),
        })
      }
      await commitRenames(pairs)
      await markConsumed(journalDir, journal, args.roots)
      return applied({ undo_handle: journal.id }, { plan }, journal.id)
    }
    if (!args.rule) return failed(ctx.dryRun, 'E_DENIED', 'a rename rule is required')
    const { files, occupied } = await listFiles(directory)
    const planned = planRename(files, directory, args.rule, occupied)
    if (!planned.ok) return failed(ctx.dryRun, planned.code, planned.explanation)
    const before = { names: planned.plan.map((item) => item.from) }
    const after = { plan: planned.plan.map((item) => ({ from: item.from, to: item.to })) }
    if (ctx.dryRun) return preview(before, after)
    const changes = planned.plan.filter((item) => item.from !== item.to)
    if (changes.length === 0) return unchanged(false, before, 'no name changed')
    await commitRenames(changes.map((item) => ({ from: item.absoluteFrom, to: item.absoluteTo })))
    const handle = newHandle()
    await saveJournal(journalDir, {
      id: handle,
      kind: 'rename_batch',
      consumed: false,
      items: changes.map((item) => ({ op: 'rename', from: item.absoluteFrom, to: item.absoluteTo })),
    })
    return applied(before, after, handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}
