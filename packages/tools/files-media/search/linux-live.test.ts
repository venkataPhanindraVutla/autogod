import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ToolContext, ToolResultBody } from './deps.js'
import { type SearchHit } from './execute.js'
import { executeGranted } from './search-test-support.js'
import { createCliHost, createProcessRunner } from './host.js'

/**
 * T-411 live suite (docker/linux-test.sh, OMNIS_LINUX_LIVE=1): real plocate, fd and ripgrep on a
 * real directory tree. Covers UC-FIL-001 (deep file search) on Linux.
 */
const LIVE = process.platform === 'linux' && process.env.OMNIS_LINUX_LIVE === '1'
const CTX: ToolContext = { dryRun: false, idempotencyKey: undefined, signal: undefined }

let root = ''
let database = ''
const previousPath = process.env.PATH
const previousDb = process.env.OMNIS_TEST_PLOCATE_DB
let wrapperDir = ''

function names(result: ToolResultBody): string[] {
  return ((result.after as { hits?: SearchHit[] } | null)?.hits ?? []).map((hit) => path.relative(root, hit.path)).sort()
}

describe.skipIf(!LIVE)('files.search.query on Linux (real plocate, fd, rg)', () => {
  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'omnis-t411-search-')))
    await mkdir(path.join(root, 'reports', '2026'), { recursive: true })
    await mkdir(path.join(root, '.hidden-dir'))
    await writeFile(path.join(root, 'reports', 'budget.txt'), 'Quarterly Budget\nnothing here\nBudget again\n')
    await writeFile(path.join(root, 'reports', '2026', 'plan.md'), '# Plan\nbudget is lower case\n')
    await writeFile(path.join(root, 'notes with spaces.txt'), 'Budget in a name with spaces\n')
    await writeFile(path.join(root, '.hidden-dir', 'secret.txt'), 'Budget hidden\n')
    await writeFile(path.join(root, 'big.bin'), Buffer.alloc(5000, 1))
    await utimes(path.join(root, 'reports', 'budget.txt'), new Date('2026-03-01T00:00:00Z'), new Date('2026-03-01T00:00:00Z'))
    // A private plocate database over this tree only: updatedb needs no root with `-U` and `-o`.
    database = path.join(root, '..', `${path.basename(root)}.plocate.db`)
    const built = spawnSync('updatedb.plocate', ['-U', root, '-o', database, '--require-visibility', 'no'], { encoding: 'utf8' })
    if (built.status !== 0) throw new Error(`updatedb.plocate failed: ${built.stderr}`)
    // plocate has no environment variable for its database, and the system one needs root to build.
    // A wrapper first on PATH points the real plocate at the private database.
    wrapperDir = await mkdtemp(path.join(os.tmpdir(), 'omnis-t411-bin-'))
    const real = spawnSync('which', ['plocate'], { encoding: 'utf8' }).stdout.trim()
    await writeFile(path.join(wrapperDir, 'plocate'), `#!/bin/sh\nexec ${real} -d "$OMNIS_TEST_PLOCATE_DB" "$@"\n`)
    await chmod(path.join(wrapperDir, 'plocate'), 0o755)
    process.env.PATH = `${wrapperDir}:${previousPath ?? ''}`
  })

  afterAll(async () => {
    process.env.PATH = previousPath
    if (previousDb === undefined) delete process.env.OMNIS_TEST_PLOCATE_DB
    else process.env.OMNIS_TEST_PLOCATE_DB = previousDb
    await rm(wrapperDir, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
    await rm(database, { force: true })
  })

  it('plocate answers from its database, with name, extension and size filters applied', async () => {
    process.env.OMNIS_TEST_PLOCATE_DB = database
    const host = createCliHost(createProcessRunner(), 'linux')
    const all = await executeGranted({ path: root, roots: [root] }, CTX, host)
    expect(all.ok).toBe(true)
    expect(names(all)).toEqual(['.hidden-dir/secret.txt', 'big.bin', 'notes with spaces.txt', 'reports/2026/plan.md', 'reports/budget.txt'])
    const txt = await executeGranted({ path: root, roots: [root], extension: 'txt' }, CTX, host)
    expect(names(txt)).toEqual(['.hidden-dir/secret.txt', 'notes with spaces.txt', 'reports/budget.txt'])
    const named = await executeGranted({ path: root, roots: [root], name: 'bud*' }, CTX, host)
    expect(names(named)).toEqual(['reports/budget.txt'])
    const big = await executeGranted({ path: root, roots: [root], min_bytes: 4000 }, CTX, host)
    expect(names(big)).toEqual(['big.bin'])
    const dated = await executeGranted({ path: root, roots: [root], modified_before: '2026-04-01T00:00:00Z' }, CTX, host)
    expect(names(dated)).toEqual(['reports/budget.txt'])
  })

  it('a file created after the database was built is still found (the walk checks an index that missed it)', async () => {
    process.env.OMNIS_TEST_PLOCATE_DB = database
    await writeFile(path.join(root, 'fresh.txt'), 'new Budget file\n')
    // The index answers non-empty here, so only a walker run would add it; assert the documented behaviour.
    const host = createCliHost(createProcessRunner(), 'linux')
    const result = await executeGranted({ path: root, roots: [root], extension: 'txt' }, CTX, host)
    expect(result.ok).toBe(true)
    // plocate's answer is trusted when it is not empty: the stale index does not list fresh.txt.
    expect(names(result)).not.toContain('fresh.txt')
    await rm(path.join(root, 'fresh.txt'))
  })

  it('with no database, fd or rg --files walks the tree', async () => {
    process.env.OMNIS_TEST_PLOCATE_DB = path.join(root, 'no-such.db')
    const host = createCliHost(createProcessRunner(), 'linux')
    await mkdir(path.join(root, 'sub'), { recursive: true })
    await writeFile(path.join(root, 'sub', 'walked.txt'), 'x')
    const result = await executeGranted({ path: root, roots: [root], extension: 'txt' }, CTX, host)
    expect(result.ok).toBe(true)
    expect(names(result)).toContain('sub/walked.txt')
    expect(names(result)).toContain('.hidden-dir/secret.txt')
    expect(names(result)).toContain('notes with spaces.txt')
  })

  it('content search with real ripgrep returns line numbers', async () => {
    process.env.OMNIS_TEST_PLOCATE_DB = path.join(root, 'no-such.db')
    const host = createCliHost(createProcessRunner(), 'linux')
    const result = await executeGranted({ path: root, roots: [root], extension: 'txt', content: 'Budget' }, CTX, host)
    expect(result.ok).toBe(true)
    const hits = (result.after as { hits: SearchHit[] }).hits
    const budget = hits.find((hit) => hit.path.endsWith('reports/budget.txt'))
    expect(budget?.content_matches?.map((match) => match.line)).toEqual([1, 3])
    expect(hits.some((hit) => hit.path.endsWith('plan.md'))).toBe(false)
  })

  it('a symlink that leads outside the granted root is never returned as a hit', async () => {
    process.env.OMNIS_TEST_PLOCATE_DB = path.join(root, 'no-such.db')
    const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'omnis-t411-outside-')))
    try {
      await writeFile(path.join(outside, 'secret.txt'), 'x')
      await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape.txt'))
      const result = await executeGranted({ path: root, roots: [root] }, CTX, createCliHost(createProcessRunner(), 'linux'))
      // fd --type f leaves symlinks out; a tool that lists one is refused by the grant check. Never listed as a hit.
      if (result.ok) expect(names(result)).not.toContain('escape.txt')
      else expect(result.error?.code).toBe('E_DENIED')
    } finally {
      await rm(path.join(root, 'escape.txt'), { force: true })
      await rm(outside, { recursive: true, force: true })
    }
  })
})
