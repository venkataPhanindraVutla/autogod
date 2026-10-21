import { lstat, readdir } from 'node:fs/promises'
import path from 'node:path'
import { defineCapability } from '@omnis/capability-spec'
import { defineTool } from '@omnis/shared'
import type { ToolContext, ToolResultBody } from '@omnis/shared'
import { z } from 'zod'
import { isTrashPath, resolveRoot } from './confine.js'
import { storageLog } from './log.js'
import { errno, failed, succeeded } from './result.js'

const DEFAULT_LIMIT = 10

const sizeScanArgs = z.object({
  path: z.string().min(1),
  limit: z.number().int().min(1).max(10_000).optional(),
})

export const sizeScanCapability = defineCapability({
  id: 'files.storage.size_scan',
  tier: 0,
  rungs: ['T0'],
  args: sizeScanArgs,
  dry_run: false,
  idempotency_key: 'files.storage.size_scan',
  tier_escalation: [],
})

interface Ranked {
  path: string
  bytes: number
}

async function scanTree(root: string, signal: AbortSignal | undefined): Promise<{ total: number; folders: Map<string, number>; files: Ranked[] }> {
  const folders = new Map<string, number>([['.', 0]])
  const files: Ranked[] = []
  const seenInodes = new Set<string>()

  async function addAncestors(rel: string, bytes: number): Promise<void> {
    folders.set('.', (folders.get('.') ?? 0) + bytes)
    const parts = rel.split('/')
    parts.pop()
    let dir = '.'
    for (const part of parts) {
      dir = dir === '.' ? part : `${dir}/${part}`
      folders.set(dir, (folders.get(dir) ?? 0) + bytes)
    }
  }

  async function walk(abs: string, rel: string): Promise<void> {
    if (signal?.aborted) throw Object.assign(new Error('aborted'), { code: 'ABORT' })
    if (isTrashPath(rel)) return
    const stat = await lstat(abs)
    if (stat.isSymbolicLink()) return
    if (stat.isDirectory()) {
      if (!folders.has(rel)) folders.set(rel, 0)
      const names = await readdir(abs)
      for (const name of names) {
        const childRel = rel === '.' ? name : `${rel}/${name}`
        await walk(path.join(abs, name), childRel)
      }
      return
    }
    if (!stat.isFile()) return
    const inode = `${stat.dev}:${stat.ino}`
    if (seenInodes.has(inode)) return
    seenInodes.add(inode)
    files.push({ path: rel, bytes: stat.size })
    await addAncestors(rel, stat.size)
  }

  await walk(root, '.')
  return { total: folders.get('.') ?? 0, folders, files }
}

async function runSizeScan(input: unknown, ctx: ToolContext): Promise<ToolResultBody> {
  const args = sizeScanArgs.parse(input)
  if (ctx.signal?.aborted) {
    storageLog.error('storage.size_scan', { code: 'E_TIMEOUT' })
    return failed(ctx.dryRun, 'E_TIMEOUT', 'size scan stopped because the deadline elapsed')
  }
  let root: string
  try {
    root = await resolveRoot(args.path)
  } catch (error) {
    const code = errno(error)
    storageLog.error('storage.size_scan', { code: code === 'ENOTDIR' ? 'E_DENIED' : 'E_DENIED' })
    if (code === 'ENOENT') return failed(ctx.dryRun, 'E_DENIED', 'the path does not exist')
    if (code === 'EACCES' || code === 'EPERM') return failed(ctx.dryRun, 'E_DENIED', 'permission was refused')
    if (code === 'ENOTDIR') return failed(ctx.dryRun, 'E_DENIED', 'the path is not a directory')
    return failed(ctx.dryRun, 'E_DENIED', 'the filesystem refused the size scan')
  }
  try {
    const scanned = await scanTree(root, ctx.signal)
    const limit = args.limit ?? DEFAULT_LIMIT
    const folders = [...scanned.folders.entries()]
      .map(([folder, bytes]) => ({ path: folder, bytes }))
      .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
      .slice(0, limit)
    const files = scanned.files
      .sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path))
      .slice(0, limit)
    storageLog.info('storage.size_scan', { files: scanned.files.length, bytes: scanned.total })
    return succeeded(
      ctx.dryRun,
      null,
      { total_bytes: scanned.total, folders, files },
      null,
      'read-only size scan has nothing to undo',
    )
  } catch (error) {
    if (errno(error) === 'ABORT' || ctx.signal?.aborted) {
      storageLog.error('storage.size_scan', { code: 'E_TIMEOUT' })
      return failed(ctx.dryRun, 'E_TIMEOUT', 'size scan stopped because the deadline elapsed')
    }
    const code = errno(error)
    storageLog.error('storage.size_scan', { code: 'E_DENIED' })
    if (code === 'EACCES' || code === 'EPERM') return failed(ctx.dryRun, 'E_DENIED', 'permission was refused')
    return failed(ctx.dryRun, 'E_DENIED', 'the filesystem refused the size scan')
  }
}

export const sizeScan = defineTool({
  id: sizeScanCapability.id,
  description: 'Report folder sizes and the largest files under a directory. Read-only.',
  tier: sizeScanCapability.tier,
  rungs: sizeScanCapability.rungs,
  dry_run: sizeScanCapability.dry_run,
  idempotency_key: sizeScanCapability.idempotency_key ?? 'files.storage.size_scan',
  tier_escalation: sizeScanCapability.tier_escalation,
  args: {
    parse: (input) => sizeScanArgs.parse(input),
    toJSONSchema: () => sizeScanArgs.toJSONSchema() as Record<string, unknown>,
  },
  run: runSizeScan,
})
