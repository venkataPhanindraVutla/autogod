import path from 'node:path'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { chmod, formatMode, parseMode, readHidden, readMode, writeHidden, type HiddenDeps } from './fs-ops.js'
import { loadJournal, newHandle, restoreJournal, saveJournal } from './journal.js'
import { fromError } from './map-error.js'
import { resolveInside } from './paths.js'
import { applied, failed, preview } from './result.js'
import type { PermissionArgs } from './schema.js'

interface ModeSnapshot {
  mode: string
  hidden: boolean | null
}

async function snapshot(file: string, signal: AbortSignal | undefined, hidden?: HiddenDeps): Promise<ModeSnapshot> {
  return {
    mode: formatMode(await readMode(file)),
    hidden: await readHidden(file, signal, hidden),
  }
}

export async function executePermissions(args: PermissionArgs, ctx: ToolContext, hiddenDeps?: HiddenDeps): Promise<ToolResultBody> {
  try {
    if (ctx.signal?.aborted) {
      return failed(ctx.dryRun, 'E_TIMEOUT', 'the deadline elapsed before the change was confirmed')
    }
    if (args.acl) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', 'ACL edits are not available; set mode for user, group, and other')
    }
    if (args.owner) return failed(ctx.dryRun, 'E_UNSUPPORTED', 'changing ownership is not available')
    if (args.undo_handle) {
      if (!args.journal_dir) return failed(ctx.dryRun, 'E_DENIED', 'undo requires a journal directory')
      const journalDir = await resolveInside(args.roots, args.journal_dir, 'follow')
      const journal = await loadJournal(journalDir, args.undo_handle, args.roots)
      if (journal.kind !== 'permissions') return failed(ctx.dryRun, 'E_DENIED', 'undo handle is for a different capability')
      if (journal.consumed) return failed(ctx.dryRun, 'E_DENIED', 'undo was already applied')
      if (ctx.dryRun) return preview({ undo_handle: journal.id }, { plan: ['mode'] })
      await restoreJournal(journalDir, journal, args.roots, ctx.signal, hiddenDeps)
      return applied({ undo_handle: journal.id }, { plan: ['mode'] }, journal.id)
    }
    if (!args.path) return failed(ctx.dryRun, 'E_DENIED', 'a path is required')
    const file = await resolveInside(args.roots, args.path, 'follow')
    const before = await snapshot(file, ctx.signal, hiddenDeps)
    const changing = args.mode !== undefined || args.hidden !== undefined
    if (!changing) {
      return {
        ok: true,
        dry_run: ctx.dryRun,
        before,
        after: before,
        undo_handle: null,
        undo_unavailable_reason: 'a permission query changes nothing',
      }
    }
    if (args.hidden !== undefined && before.hidden === null) {
      return failed(ctx.dryRun, 'E_UNSUPPORTED', 'the hidden flag is not available on this system')
    }
    const after: ModeSnapshot = {
      mode: args.mode !== undefined ? formatMode(parseMode(args.mode)) : before.mode,
      hidden: args.hidden !== undefined ? args.hidden : before.hidden,
    }
    if (ctx.dryRun) return preview(before, after)
    if (!args.journal_dir) return failed(false, 'E_DENIED', 'a journal directory is required')
    const journalDir = await resolveInside(args.roots, args.journal_dir, 'follow')
    if (args.mode !== undefined) await chmod(path.resolve(file), parseMode(args.mode))
    // Linux hides by renaming, so the file may now live under another name: read back from there.
    const current = args.hidden !== undefined ? await writeHidden(file, args.hidden, ctx.signal, hiddenDeps) : file
    const confirmed: ModeSnapshot & { path?: string } = await snapshot(current, ctx.signal, hiddenDeps)
    if (current !== file) confirmed.path = current
    if (confirmed.mode !== after.mode || (args.hidden !== undefined && confirmed.hidden !== args.hidden)) {
      return { ...failed(false, 'E_PARTIAL', 'the file system did not confirm the change', before), after: confirmed }
    }
    const handle = newHandle()
    await saveJournal(journalDir, {
      id: handle,
      kind: 'permissions',
      consumed: false,
      items: [{ op: 'mode', path: current, mode: parseMode(before.mode), hidden: before.hidden }],
    })
    return applied(before, confirmed, handle)
  } catch (error) {
    return fromError(ctx.dryRun, error)
  }
}
