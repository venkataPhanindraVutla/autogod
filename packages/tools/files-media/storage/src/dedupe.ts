import { createHash } from 'node:crypto'
import { defineCapability } from '@omnis/capability-spec'
import { defineTool } from '@omnis/shared'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { z } from 'zod'
import { hasGlob, insideRoot, isTrashPath, relativeInside, resolveRoot } from './confine.js'
import { storageLog } from './log.js'
import { errno, failed, succeeded } from './result.js'
import { discardJournal, openJournal, relocate, sealJournal } from './trash.js'
import { hashFile, hashPrefix, listFiles, PARTIAL_BYTES } from './walk.js'
import type { ListedFile } from './walk.js'

const dedupeArgs = z.object({
  path: z.string().min(1),
  paths: z.array(z.string().min(1)).optional(),
  preview_token: z.string().min(1).optional(),
})

const escalation = [
  { trigger: 'glob_delete' as const, raise_to: 3 as const },
  { trigger: 'path_outside_root' as const, raise_to: 3 as const },
]

export const dedupeCapability = defineCapability({
  id: 'files.storage.dedupe',
  tier: 1,
  rungs: ['T0'],
  args: dedupeArgs,
  dry_run: true,
  idempotency_key: 'files.storage.dedupe',
  tier_escalation: escalation,
})

interface Group {
  hash: string
  bytes: number
  paths: string[]
}

function refusal(dryRun: boolean, trigger: 'glob_delete' | 'path_outside_root'): ToolResultBody {
  storageLog.error('storage.dedupe', { code: 'E_DENIED', trigger })
  return failed(dryRun, 'E_DENIED', `refused ${trigger}`)
}

/**
 * The token covers the duplicate set, not file bytes. A live delete has to
 * present the token from a preview so a bare apply cannot remove files.
 */
function previewToken(groups: readonly Group[]): string {
  const body = groups.map((group) => ({ hash: group.hash, paths: group.paths }))
  return createHash('sha256').update(JSON.stringify(body)).digest('hex')
}

function present(groups: readonly Group[]): {
  groups: { hash: string; bytes: number; keep: string; duplicates: string[] }[]
  preview_token: string
  suggested_removals: string[]
} {
  const suggested = groups.flatMap((group) => group.paths.slice(1))
  return {
    groups: groups.map((group) => ({
      hash: group.hash,
      bytes: group.bytes,
      keep: group.paths[0]!,
      duplicates: group.paths.slice(1),
    })),
    preview_token: previewToken(groups),
    suggested_removals: suggested,
  }
}

async function groupDuplicates(files: readonly ListedFile[], signal: AbortSignal | undefined): Promise<Group[]> {
  const bySize = new Map<number, ListedFile[]>()
  for (const file of files) {
    const list = bySize.get(file.bytes) ?? []
    list.push(file)
    bySize.set(file.bytes, list)
  }
  const groups: Group[] = []
  for (const [bytes, sameSize] of bySize) {
    if (sameSize.length < 2) continue
    const byPartial = new Map<string, ListedFile[]>()
    for (const file of sameSize) {
      if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT' })
      const partial = await hashPrefix(file.abs, Math.min(PARTIAL_BYTES, file.bytes))
      const list = byPartial.get(partial) ?? []
      list.push(file)
      byPartial.set(partial, list)
    }
    for (const samePartial of byPartial.values()) {
      if (samePartial.length < 2) continue
      const byFull = new Map<string, ListedFile[]>()
      for (const file of samePartial) {
        const full = await hashFile(file.abs, signal)
        const list = byFull.get(full) ?? []
        list.push(file)
        byFull.set(full, list)
      }
      for (const [hash, same] of byFull) {
        if (same.length < 2) continue
        groups.push({
          hash,
          bytes,
          paths: same.map((file) => file.rel).sort((a, b) => a.localeCompare(b)),
        })
      }
    }
  }
  groups.sort((a, b) => a.hash.localeCompare(b.hash))
  return groups
}

async function runDedupe(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
  const args = dedupeArgs.parse(input)
  const dryRun = ctx.dryRun
  if (ctx.signal?.aborted) {
    storageLog.error('storage.dedupe', { code: 'E_TIMEOUT' })
    return failed(dryRun, 'E_TIMEOUT', 'dedupe stopped because the deadline elapsed')
  }
  if (hasGlob([args.path, ...(args.paths ?? []), ...(args.preview_token ? [args.preview_token] : [])])) {
    return refusal(dryRun, 'glob_delete')
  }

  let root: string
  try {
    root = await resolveRoot(args.path)
  } catch (error) {
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    if (errno(error) === 'ENOENT') return failed(dryRun, 'E_DENIED', 'the path does not exist')
    if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
    if (errno(error) === 'ENOTDIR') return failed(dryRun, 'E_DENIED', 'the path is not a directory')
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the dedupe')
  }

  const wanted: string[] = []
  for (const entry of args.paths ?? []) {
    const abs = insideRoot(root, entry)
    const rel = abs ? relativeInside(root, abs) : null
    if (!abs || !rel || rel === '.' || isTrashPath(rel)) return refusal(dryRun, 'path_outside_root')
    wanted.push(rel)
  }

  let files: ListedFile[]
  let groups: Group[]
  try {
    files = await listFiles(root, '.')
    groups = await groupDuplicates(files, ctx.signal)
  } catch (error) {
    if (errno(error) === 'ABORT' || ctx.signal?.aborted) {
      storageLog.error('storage.dedupe', { code: 'E_TIMEOUT' })
      return failed(dryRun, 'E_TIMEOUT', 'dedupe stopped because the deadline elapsed')
    }
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    if (errno(error) === 'EACCES' || errno(error) === 'EPERM') return failed(dryRun, 'E_DENIED', 'permission was refused')
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the dedupe')
  }

  const preview = present(groups)
  const before = { groups: preview.groups }
  if (wanted.length === 0) {
    storageLog.info('storage.dedupe', { groups: groups.length, dry_run: dryRun })
    return succeeded(dryRun, before, preview, null, 'dedupe does not delete without a preview selection')
  }
  if (dryRun) {
    storageLog.info('storage.dedupe', { groups: groups.length, files: wanted.length, dry_run: true })
    return succeeded(true, before, { ...preview, planned_removals: wanted }, null, 'dry run applies nothing')
  }
  if (!args.preview_token) {
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    return failed(dryRun, 'E_DENIED', 'dedupe does not delete without a preview')
  }
  if (args.preview_token !== preview.preview_token) {
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    return failed(dryRun, 'E_DENIED', 'the preview token does not match the current duplicate set')
  }

  const members = new Set(groups.flatMap((group) => group.paths))
  for (const rel of wanted) {
    if (!members.has(rel)) {
      storageLog.error('storage.dedupe', { code: 'E_DENIED' })
      return failed(dryRun, 'E_DENIED', 'a removal path is not a confirmed duplicate')
    }
  }
  for (const group of groups) {
    const survivors = group.paths.filter((rel) => !wanted.includes(rel))
    const victims = group.paths.filter((rel) => wanted.includes(rel))
    if (victims.length > 0 && survivors.length === 0) {
      storageLog.error('storage.dedupe', { code: 'E_DENIED' })
      return failed(dryRun, 'E_DENIED', 'dedupe refuses to remove the last copy of a file')
    }
  }

  const byRel = new Map(files.map((file) => [file.rel, file]))
  const planned = wanted.map((rel) => byRel.get(rel)).filter((file): file is ListedFile => file !== undefined)
  if (planned.length !== wanted.length) {
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    return failed(dryRun, 'E_DENIED', 'a removal path is not a regular file inside the root')
  }

  let handle: string
  try {
    handle = await openJournal(root)
  } catch {
    storageLog.error('storage.dedupe', { code: 'E_DENIED' })
    return failed(dryRun, 'E_DENIED', 'the filesystem refused the dedupe')
  }
  const moved: string[] = []
  for (const file of planned) {
    if (ctx.signal?.aborted) {
      if (moved.length === 0) {
        await discardJournal(root, handle)
        storageLog.error('storage.dedupe', { code: 'E_TIMEOUT' })
        return failed(dryRun, 'E_TIMEOUT', 'dedupe stopped because the deadline elapsed')
      }
      await sealJournal(root, handle, moved)
      storageLog.error('storage.dedupe', { code: 'E_PARTIAL', files: moved.length })
      return failed(dryRun, 'E_PARTIAL', 'dedupe stopped after the deadline with a partial journal', before, {
        handle,
        after: { removed: moved },
      })
    }
    try {
      await relocate(root, handle, file)
      moved.push(file.rel)
    } catch {
      if (moved.length === 0) await discardJournal(root, handle)
      else await sealJournal(root, handle, moved)
      storageLog.error('storage.dedupe', { code: moved.length > 0 ? 'E_PARTIAL' : 'E_DENIED' })
      if (moved.length > 0) {
        return failed(dryRun, 'E_PARTIAL', 'dedupe stopped after a filesystem refusal', before, {
          handle,
          after: { removed: moved },
        })
      }
      return failed(dryRun, 'E_DENIED', 'the filesystem refused the dedupe')
    }
  }
  await sealJournal(root, handle, moved)
  storageLog.info('storage.dedupe', { files: moved.length, dry_run: false })
  return succeeded(false, before, { ...preview, removed: moved }, handle)
}

export const dedupe = defineTool({
  id: dedupeCapability.id,
  description: 'Find duplicates by size, a prefix hash, then BLAKE3. Deletes only paths named after a preview.',
  tier: dedupeCapability.tier,
  rungs: dedupeCapability.rungs,
  dry_run: dedupeCapability.dry_run,
  idempotency_key: dedupeCapability.idempotency_key ?? 'files.storage.dedupe',
  tier_escalation: dedupeCapability.tier_escalation,
  args: {
    parse: (input) => dedupeArgs.parse(input),
    toJSONSchema: () => dedupeArgs.toJSONSchema() as Record<string, unknown>,
  },
  run: runDedupe,
})
