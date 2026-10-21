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

async function listFiles(
  roots: readonly string[],
  directory: string,
): Promise<{ files: NamedFile[]; occupied: Set<string> }> {
  const dirents = await readdir(directory, { withFileTypes: true })
  const occupied = new Set(dirents.map((dirent) => dirent.name))
  const files: NamedFile[] = []
  for (const dirent of dirents) {
    if (!dirent.isFile() && !dirent.isSymbolicLink()) continue
    const absolute = path.join(directory, dirent.name)
    // realpath, not the lexical path: a symlink child that leaves the root is refused
    // before any rename, and the path we keep is the one that passed that check.
    const confined = await resolveInside(roots, absolute, 'follow')
    const stats = await lstat(confined)
    files.push({ name: path.basename(confined), absolute: confined, size: stats.size, mtimeMs: stats.mtimeMs })
  }
  return { files, occupied }
}

/** Both ends are realpath'd. An outside target fails the whole batch before the first rename. */
async function confinePairs(
  roots: readonly string[],
  pairs: readonly { from: string; to: string }[],
): Promise<{ from: string; to: string }[]> {
  const confined: { from: string; to: string }[] = []
  for (const pair of pairs) {
    confined.push({
      from: await resolveInside(roots, pair.from, 'follow'),
      to: await resolveInside(roots, pair.to, 'follow'),
    })
  }
  return confined
}

export async function executeRename(args: RenameArgs, ctx: ToolContext): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) return deadline(ctx.dryRun)
    // follow, not entry: readdir and rename follow a directory symlink, so the
    // real directory has to sit inside a granted root before either call.
    const directory = await resolveInside(args.roots, args.path, 'follow')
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
        pairs.push({ from: item.to, to: item.from })
      }
      await commitRenames(await confinePairs(args.roots, pairs))
      await markConsumed(journalDir, journal, args.roots)
      return applied({ undo_handle: journal.id }, { plan }, journal.id)
    }
    if (!args.rule) return failed(ctx.dryRun, 'E_DENIED', 'a rename rule is required')
    const { files, occupied } = await listFiles(args.roots, directory)
    const planned = planRename(files, directory, args.rule, occupied)
    if (!planned.ok) return failed(ctx.dryRun, planned.code, planned.explanation)
    const before = { names: planned.plan.map((item) => item.from) }
    const after = { plan: planned.plan.map((item) => ({ from: item.from, to: item.to })) }
    if (ctx.dryRun) return preview(before, after)
    const changes = planned.plan.filter((item) => item.from !== item.to)
    if (changes.length === 0) return unchanged(false, before, 'no name changed')
    const pairs = await confinePairs(
      args.roots,
      changes.map((item) => ({ from: item.absoluteFrom, to: item.absoluteTo })),
    )
    await commitRenames(pairs)
    const handle = newHandle()
    await saveJournal(journalDir, {
      id: handle,
      kind: 'rename_batch',
      consumed: false,
      items: pairs.map((item) => ({ op: 'rename', from: item.from, to: item.to })),
    })
    return applied(before, after, handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}
