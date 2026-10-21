import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { CapabilitySchema } from '@omnis/capability-spec'
import { afterEach, describe, expect, it } from 'vitest'
import { blake3Hex } from './blake3.js'
import { cacheCleanup, cacheCleanupCapability } from './cache-cleanup.js'
import { dedupe, dedupeCapability } from './dedupe.js'
import { setStorageLogSink } from './log.js'
import { sizeScan, sizeScanCapability } from './size-scan.js'
import type { ToolContext } from '@omnis/shared'

const VECTORS: ReadonlyArray<{ len: number; hash: string }> = [
  { len: 0, hash: 'af1349b9f5f9a1a6a0404dea36dcc9499bcb25c9adc112b7cc9a93cae41f3262' },
  { len: 1, hash: '2d3adedff11b61f14c886e35afa036736dcd87a74d27b5c1510225d0f592e213' },
  { len: 63, hash: 'e9bc37a594daad83be9470df7f7b3798297c3d834ce80ba85d6e207627b7db7b' },
  { len: 64, hash: '4eed7141ea4a5cd4b788606bd23f46e212af9cacebacdc7d1f4c6dc7f2511b98' },
  { len: 65, hash: 'de1e5fa0be70df6d2be8fffd0e99ceaa8eb6e8c93a63f2d8d1c30ecb6b263dee' },
  { len: 1023, hash: '10108970eeda3eb932baac1428c7a2163b0e924c9a9e25b35bba72b28f70bd11' },
  { len: 1024, hash: '42214739f095a406f3fc83deb889744ac00df831c10daa55189b5d121c855af7' },
  { len: 1025, hash: 'd00278ae47eb27b34faecf67b4fe263f82d5412916c1ffd97c8cb7fb814b8444' },
  { len: 2048, hash: 'e776b6028c7cd22a4d0ba182a8bf62205d2ef576467e838ed6f2529b85fba24a' },
  { len: 2049, hash: '5f4d72f40d7a5f82b15ca2b2e44b1de3c2ef86c426c95c1af0b6879522563030' },
  { len: 4096, hash: '015094013f57a5277b59d8475c0501042c0b642e531b0a1c8f58d2163229e969' },
]

const SECRET = 'sk-storagesecretvalue99'
const BODY = `PRIVATE-BODY-SENTINEL ${SECRET}`

function ctx(dryRun: boolean, signal?: AbortSignal): ToolContext {
  return { dryRun, idempotencyKey: 't-113', signal }
}

async function fixture(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'omnis-t113-'))
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file)
    return true
  } catch {
    return false
  }
}

describe('T-113 storage', () => {
  const roots: string[] = []
  const lines: string[] = []

  afterEach(async () => {
    setStorageLogSink(() => {})
    lines.length = 0
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
  })

  it('matches the BLAKE3 test vectors for empty, block, and chunk boundaries', () => {
    for (const vector of VECTORS) {
      const input = Buffer.alloc(vector.len)
      for (let i = 0; i < vector.len; i += 1) input[i] = i % 251
      expect(blake3Hex(input)).toBe(vector.hash)
    }
  })

  it('files.storage.size_scan reports folder totals and the largest files', async () => {
    const root = await fixture()
    roots.push(root)
    await mkdir(path.join(root, 'big'), { recursive: true })
    await mkdir(path.join(root, 'small'), { recursive: true })
    await writeFile(path.join(root, 'big', 'hog.bin'), Buffer.alloc(1000))
    await writeFile(path.join(root, 'small', 'note.txt'), Buffer.alloc(10))
    const result = await sizeScan.run({ path: root, limit: 10 }, ctx(false))
    expect(result.ok).toBe(true)
    expect(result.undo_handle).toBeNull()
    const after = result.after as {
      total_bytes: number
      folders: { path: string; bytes: number }[]
      files: { path: string; bytes: number }[]
    }
    expect(after.total_bytes).toBe(1010)
    expect(after.files[0]).toEqual({ path: 'big/hog.bin', bytes: 1000 })
    const big = after.folders.find((folder) => folder.path === 'big')
    const small = after.folders.find((folder) => folder.path === 'small')
    expect(big?.bytes).toBe(1000)
    expect(small?.bytes).toBe(10)
  })

  it('files.storage.size_scan returns E_DENIED when the path does not exist', async () => {
    const root = await fixture()
    roots.push(root)
    const result = await sizeScan.run({ path: path.join(root, 'missing') }, ctx(false))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe('the path does not exist')
  })

  it('files.storage.size_scan returns E_TIMEOUT when the signal is already aborted', async () => {
    const root = await fixture()
    roots.push(root)
    const result = await sizeScan.run({ path: root }, ctx(false, AbortSignal.abort()))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_TIMEOUT')
  })

  it('Cleanup touches only allowlisted paths', async () => {
    const root = await fixture()
    roots.push(root)
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await mkdir(path.join(root, 'Documents'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'junk.txt'), 'temp')
    await writeFile(path.join(root, 'Documents', 'keep.txt'), BODY)
    const preview = await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(true))
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.undo_handle).toBeNull()
    expect(await exists(path.join(root, 'Caches', 'junk.txt'))).toBe(true)
    const applied = await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(false))
    expect(applied.ok).toBe(true)
    expect(applied.undo_handle).toMatch(/^trash_[0-9a-f-]{36}$/)
    expect(await exists(path.join(root, 'Caches', 'junk.txt'))).toBe(false)
    expect(await readFile(path.join(root, 'Documents', 'keep.txt'), 'utf8')).toBe(BODY)
    const restored = await cacheCleanup.run({ path: root, undo_handle: applied.undo_handle! }, ctx(false))
    expect(restored.ok).toBe(true)
    expect(await readFile(path.join(root, 'Caches', 'junk.txt'), 'utf8')).toBe('temp')
  })

  it('a dry run must not delete', async () => {
    const root = await fixture()
    roots.push(root)
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'junk.txt'), 'temp')
    await writeFile(path.join(root, 'a.txt'), 'same-bytes')
    await writeFile(path.join(root, 'b.txt'), 'same-bytes')
    const cleaned = await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(true))
    const duped = await dedupe.run({ path: root, paths: ['b.txt'] }, ctx(true))
    expect(cleaned.dry_run).toBe(true)
    expect(duped.dry_run).toBe(true)
    expect(await exists(path.join(root, 'Caches', 'junk.txt'))).toBe(true)
    expect(await exists(path.join(root, 'b.txt'))).toBe(true)
  })

  it('files.storage.cache_cleanup returns E_DENIED for a glob delete and deletes nothing', async () => {
    const root = await fixture()
    roots.push(root)
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'junk.txt'), 'temp')
    const result = await cacheCleanup.run({ path: root, paths: ['Caches/*'] }, ctx(false))
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'refused glob_delete' })
    expect(await exists(path.join(root, 'Caches', 'junk.txt'))).toBe(true)
  })

  it('files.storage.cache_cleanup returns E_DENIED for a path outside the root and deletes nothing', async () => {
    const root = await fixture()
    roots.push(root)
    const outside = await fixture()
    roots.push(outside)
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'junk.txt'), 'temp')
    await writeFile(path.join(outside, 'secret.txt'), BODY)
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'Caches', 'link'))
    const escaped = await cacheCleanup.run({ path: root, paths: ['Caches', path.join(outside, 'secret.txt')] }, ctx(false))
    expect(escaped.ok).toBe(false)
    expect(escaped.error?.code).toBe('E_DENIED')
    expect(escaped.error?.explanation).toBe('refused path_outside_root')
    expect(await exists(path.join(root, 'Caches', 'junk.txt'))).toBe(true)
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe(BODY)
    const linked = await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(false))
    expect(linked.ok).toBe(true)
    expect(await readFile(path.join(outside, 'secret.txt'), 'utf8')).toBe(BODY)
    expect(await exists(path.join(root, 'Caches', 'link'))).toBe(true)
  })

  it('files.storage.cache_cleanup returns E_PARTIAL when aborted after a removal', async () => {
    const root = await fixture()
    roots.push(root)
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'a.txt'), 'a')
    await writeFile(path.join(root, 'Caches', 'b.txt'), 'b')
    let reads = 0
    const signal = {
      get aborted() {
        reads += 1
        return reads >= 3
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false
      },
      onabort: null,
      reason: undefined,
      throwIfAborted() {},
    } as AbortSignal
    const result = await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(false, signal))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.undo_handle).toMatch(/^trash_/)
    const removed = (result.after as { removed: string[] }).removed
    expect(removed).toEqual(['Caches/a.txt'])
    expect(await exists(path.join(root, 'Caches', 'a.txt'))).toBe(false)
    expect(await exists(path.join(root, 'Caches', 'b.txt'))).toBe(true)
  })

  it('dedupe never deletes without preview', async () => {
    const root = await fixture()
    roots.push(root)
    await writeFile(path.join(root, 'a.txt'), 'same-bytes')
    await writeFile(path.join(root, 'b.txt'), 'same-bytes')
    const preview = await dedupe.run({ path: root }, ctx(true))
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(await exists(path.join(root, 'b.txt'))).toBe(true)
    const after = preview.after as { preview_token: string; suggested_removals: string[] }
    expect(after.suggested_removals).toEqual(['b.txt'])
    const bare = await dedupe.run({ path: root, paths: ['b.txt'] }, ctx(false))
    expect(bare.ok).toBe(false)
    expect(bare.error).toEqual({ code: 'E_DENIED', explanation: 'dedupe does not delete without a preview' })
    expect(await exists(path.join(root, 'b.txt'))).toBe(true)
    const applied = await dedupe.run(
      { path: root, paths: ['b.txt'], preview_token: after.preview_token },
      ctx(false),
    )
    expect(applied.ok).toBe(true)
    expect(await exists(path.join(root, 'a.txt'))).toBe(true)
    expect(await exists(path.join(root, 'b.txt'))).toBe(false)
  })

  it('files.storage.dedupe confirms identity with full BLAKE3 after the size and prefix stages', async () => {
    const root = await fixture()
    roots.push(root)
    const prefix = Buffer.alloc(4096, 7)
    const left = Buffer.concat([prefix, Buffer.from([1])])
    const right = Buffer.concat([prefix, Buffer.from([2])])
    await writeFile(path.join(root, 'prefix-left.bin'), left)
    await writeFile(path.join(root, 'prefix-right.bin'), right)
    await writeFile(path.join(root, 'other-a.bin'), Buffer.alloc(4101, 1))
    await writeFile(path.join(root, 'other-b.bin'), Buffer.alloc(4101, 2))
    await writeFile(path.join(root, 'only.bin'), Buffer.from('unique'))
    const result = await dedupe.run({ path: root }, ctx(true))
    expect(result.ok).toBe(true)
    const groups = (result.after as { groups: { paths: string[] }[] }).groups
    expect(groups).toEqual([])
  })

  it('files.storage.dedupe returns E_DENIED for a path outside the root and deletes nothing', async () => {
    const root = await fixture()
    roots.push(root)
    const outside = await fixture()
    roots.push(outside)
    await writeFile(path.join(root, 'a.txt'), 'same-bytes')
    await writeFile(path.join(root, 'b.txt'), 'same-bytes')
    await writeFile(path.join(outside, 'c.txt'), BODY)
    const preview = await dedupe.run({ path: root }, ctx(true))
    const token = (preview.after as { preview_token: string }).preview_token
    const result = await dedupe.run(
      { path: root, paths: [path.join(outside, 'c.txt')], preview_token: token },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.explanation).toBe('refused path_outside_root')
    expect(await exists(path.join(root, 'b.txt'))).toBe(true)
    expect(await readFile(path.join(outside, 'c.txt'), 'utf8')).toBe(BODY)
  })

  it('files.storage.dedupe returns E_DENIED for a glob delete and deletes nothing', async () => {
    const root = await fixture()
    roots.push(root)
    await writeFile(path.join(root, 'a.txt'), 'same-bytes')
    await writeFile(path.join(root, 'b.txt'), 'same-bytes')
    const result = await dedupe.run({ path: root, paths: ['*.txt'] }, ctx(false))
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe('refused glob_delete')
    expect(await exists(path.join(root, 'a.txt'))).toBe(true)
  })

  it('files.storage.dedupe returns E_TIMEOUT when the signal is already aborted', async () => {
    const root = await fixture()
    roots.push(root)
    const result = await dedupe.run({ path: root }, ctx(false, AbortSignal.abort()))
    expect(result.error?.code).toBe('E_TIMEOUT')
  })

  it('does not copy file bodies or secrets into errors or logs', async () => {
    const root = await fixture()
    roots.push(root)
    setStorageLogSink((line) => lines.push(line))
    await mkdir(path.join(root, 'Caches'), { recursive: true })
    await writeFile(path.join(root, 'Caches', 'note.txt'), BODY)
    await writeFile(path.join(root, 'copy.txt'), BODY)
    await cacheCleanup.run({ path: root, paths: ['Caches'] }, ctx(false))
    await dedupe.run({ path: root }, ctx(true))
    const blob = `${lines.join('\n')}`
    expect(blob).not.toContain(SECRET)
    expect(blob).not.toContain('PRIVATE-BODY-SENTINEL')
    const denied = await cacheCleanup.run({ path: root, paths: [`Caches/${SECRET}`] }, ctx(false))
    expect(denied.error?.explanation ?? '').not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('declares contract tier, dry_run, idempotency, and the existing escalation triggers', () => {
    for (const capability of [sizeScanCapability, cacheCleanupCapability, dedupeCapability]) {
      expect(CapabilitySchema.parse(capability).id).toBe(capability.id)
    }
    expect(sizeScanCapability.tier).toBe(0)
    expect(sizeScanCapability.rungs).toEqual(['T0'])
    expect(cacheCleanupCapability.tier).toBe(1)
    expect(cacheCleanupCapability.dry_run).toBe(true)
    expect(cacheCleanupCapability.idempotency_key).toBe('files.storage.cache_cleanup')
    expect(cacheCleanupCapability.tier_escalation).toEqual([
      { trigger: 'glob_delete', raise_to: 3 },
      { trigger: 'path_outside_root', raise_to: 3 },
    ])
    expect(dedupeCapability.tier_escalation).toEqual(cacheCleanupCapability.tier_escalation)
    expect(dedupe.idempotency_key).toBe('files.storage.dedupe')
    expect(sizeScan.idempotency_key).toBe('files.storage.size_scan')
  })
})
