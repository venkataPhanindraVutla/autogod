import { lstat } from 'node:fs/promises'
import { defineCapability } from '@omnis/capability-spec'
import { defineTool } from '@omnis/shared'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { z } from 'zod'
import { hasGlob, insideRoot, isTrashPath, relativeInside, resolveRoot } from './confine.js'
import { storageLog } from './log.js'
import { errno, failed, succeeded } from './result.js'
import { listFiles } from './walk.js'
import { discardJournal, openJournal, readJournal, relocate, restoreJournal, sealJournal } from './trash.js'

const cleanupArgs = z
  .object({
    path: z.string().min(1),
    paths: z.array(z.string().min(1)).optional(),
    undo_handle: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const undoing = value.undo_handle !== undefined
    const listed = value.paths !== undefined && value.paths.length > 0
    if (undoing === listed) {
      ctx.addIssue({
        code: 'custom',
        message: 'cleanup takes an allowlist or an undo handle, not both and not neither',
        path: ['paths'],
      })
    }
  })

const escalation = [
  { trigger: 'glob_delete' as const, raise_to: 3 as const },
  { trigger: 'path_outside_root' as const, raise_to: 3 as const },
]

export const cacheCleanupCapability = defineCapability({
  id: 'files.storage.cache_cleanup',
  tier: 1,
  rungs: ['T0'],
  args: cleanupArgs,
  dry_run: true,
  idempotency_key: 'files.storage.cache_cleanup',
  tier_escalation: escalation,
})

interface Planned {
  abs: string
  rel: string
  bytes: number
}

function refusal(dryRun: boolean, trigger: 'glob_delete' | 'path_outside_root'): ToolResultBody {
  storageLog.error('storage.cache_cleanup', { code: 'E_DENIED', trigger })
  return failed(dryRun, 'E_DENIED', `refused ${trigger}`)
}

async function collectAllowlist(root: string, allow: readonly string[], dryRun: boolean): Promise<Planned[] | ToolResultBody> {
  const planned: Planned[] = []
  const seen = new Set<string>()
  for (const entry of allow) {
    const abs = insideRoot(root, entry)
    if (!abs) return refusal(dryRun, 'path_outside_root')
    const rel = relativeInside(root, abs)
    if (!rel || isTrashPath(rel)) return refusal(dryRun, 'path_outside_root')
    let stat
    try {
      stat = await lstat(abs)
    } catch (error) {
      if (errno(error) === 'ENOENT') continue
      throw error
    }
    if (stat.isSymbolicLink()) {
      // A link may name something outside the allowlist. Do not follow it.
      return refusal(dryRun, 'path_outside_root')
    }
    if (stat.isFile()) {
      if (!seen.has(rel)) {
        seen.add(rel)
        planned.push({ abs, rel, bytes: stat.size })
      }
      continue
    }
    if (!stat.isDirectory()) continue
    const nested = await listFiles(abs, rel)
    for (const file of nested) {
      if (seen.has(file.rel) || isTrashPath(file.rel)) continue
      if (!insideRoot(root, file.abs)) return refusal(dryRun, 'path_outside_root')
      seen.add(file.rel)
      planned.push(file)
    }
  }
  planned.sort((a, b) => a.rel.localeCompare(b.rel))
  return planned
}

async function runCleanup(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
  const args = cleanupArgs.parse(input)
  const dryRun = ctx.dryRun
  if (ctx.signal?.aborted) {
    storageLog.error('storage.cache_cleanup', { code: 'E_TIMEOUT' })
    return failed(dryRun, 'E_TIMEOUT', 'cleanup stopped because the deadline elapsed')
  }
  const quoted = [args.path, ...(args.paths ?? []), ...(args.undo_handle ? [args.undo_handle] : [])]
  if (hasGlob(quoted)) return refusal(dryRun, 'glob_delete')

  let root: string
  try {
    root = await resolveRoot(args.path)
  } catch (error) {
    storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
    if (errno(error) === 'ENOENT') return failed(dryRun, 'E_DENIED', 'the path does not exist')
    if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
    if (errno(error) === 'ENOTDIR') return failed(dryRun, 'E_DENIED', 'the path is not a directory')
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the cleanup')
  }

  if (args.undo_handle) {
    let journal
    try {
      journal = await readJournal(root, args.undo_handle)
    } catch (error) {
      storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
      if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
      return failed(dryRun, 'E_DENIED', 'the filesystem refused the undo')
    }
    if (!journal) {
      storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
      return failed(dryRun, 'E_DENIED', 'the undo handle does not name a journal inside the root')
    }
    const before = { files: journal.entries.map((entry) => entry.rel) }
    if (dryRun) {
      storageLog.info('storage.cache_cleanup', { files: journal.entries.length, dry_run: true })
      return succeeded(true, before, { restore: journal.entries.map((entry) => entry.rel) }, null, 'dry run applies nothing')
    }
    try {
      const restored = await restoreJournal(root, args.undo_handle)
      storageLog.info('storage.cache_cleanup', { files: restored.length, dry_run: false })
      return succeeded(false, before, { restored }, null, 'the journal was restored and removed')
    } catch (error) {
      storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
      if (errno(error) === 'EEXIST') return failed(dryRun, 'E_DENIED', 'undo would overwrite a file that is already present')
      if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
      return failed(dryRun, 'E_DENIED', 'the filesystem refused the undo')
    }
  }

  let planned: Planned[]
  try {
    const collected = await collectAllowlist(root, args.paths ?? [], dryRun)
    if (!Array.isArray(collected)) return collected
    planned = collected
  } catch (error) {
    if (errno(error) === 'ABORT' || ctx.signal?.aborted) {
      storageLog.error('storage.cache_cleanup', { code: 'E_TIMEOUT' })
      return failed(dryRun, 'E_TIMEOUT', 'cleanup stopped because the deadline elapsed')
    }
    storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
    if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the cleanup')
  }

  const before = { files: planned.map((file) => ({ path: file.rel, bytes: file.bytes })) }
  const bytes = planned.reduce((sum, file) => sum + file.bytes, 0)
  if (dryRun) {
    storageLog.info('storage.cache_cleanup', { files: planned.length, bytes, dry_run: true })
    return succeeded(true, before, { files: before.files, bytes }, null, 'dry run applies nothing')
  }
  if (planned.length === 0) {
    storageLog.info('storage.cache_cleanup', { files: 0, bytes: 0, dry_run: false })
    return succeeded(false, before, { removed: [], bytes: 0 }, null, 'nothing to remove')
  }

  let handle: string
  try {
    handle = await openJournal(root)
  } catch (error) {
    storageLog.error('storage.cache_cleanup', { code: 'E_DENIED' })
    if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the cleanup')
  }
  const moved: Planned[] = []
  for (const file of planned) {
    if (ctx.signal?.aborted) {
      if (moved.length === 0) {
        await discardJournal(root, handle)
        storageLog.error('storage.cache_cleanup', { code: 'E_TIMEOUT' })
        return failed(dryRun, 'E_TIMEOUT', 'cleanup stopped because the deadline elapsed')
      }
      await sealJournal(root, handle, moved.map((item) => item.rel))
      storageLog.error('storage.cache_cleanup', { code: 'E_PARTIAL', files: moved.length })
      return failed(dryRun, 'E_PARTIAL', 'cleanup stopped after the deadline with a partial journal', before, {
        handle,
        after: { removed: moved.map((item) => item.rel) },
      })
    }
    try {
      await relocate(root, handle, file)
      moved.push(file)
    } catch (error) {
      if (moved.length === 0) await discardJournal(root, handle)
      else await sealJournal(root, handle, moved.map((item) => item.rel))
      storageLog.error('storage.cache_cleanup', { code: moved.length > 0 ? 'E_PARTIAL' : 'E_DENIED' })
      if (moved.length > 0) {
        return failed(dryRun, 'E_PARTIAL', 'cleanup stopped after a filesystem refusal', before, {
          handle,
          after: { removed: moved.map((item) => item.rel) },
        })
      }
      if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
      return failed(dryRun, 'E_DENIED', 'the filesystem refused the cleanup')
    }
  }
  await sealJournal(root, handle, moved.map((item) => item.rel))
  storageLog.info('storage.cache_cleanup', { files: moved.length, bytes, dry_run: false })
  return succeeded(
    false,
    before,
    { removed: moved.map((file) => file.rel), bytes },
    handle,
  )
}

export const cacheCleanup = defineTool({
  id: cacheCleanupCapability.id,
  description: 'Move allowlisted cache files into an in-root trash journal. A dry run deletes nothing.',
  tier: cacheCleanupCapability.tier,
  rungs: cacheCleanupCapability.rungs,
  dry_run: cacheCleanupCapability.dry_run,
  idempotency_key: cacheCleanupCapability.idempotency_key ?? 'files.storage.cache_cleanup',
  tier_escalation: cacheCleanupCapability.tier_escalation,
  args: {
    parse: (input) => cleanupArgs.parse(input),
    toJSONSchema: () => cleanupArgs.toJSONSchema() as Record<string, unknown>,
  },
  run: runCleanup,
})
