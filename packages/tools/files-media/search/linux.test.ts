import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolContext, ToolResultBody } from './deps.js'
import { executeSearch, type SearchHit } from './execute.js'
import { createCliHost, createProcessRunner, type CommandResult, type CommandRunner } from './host.js'
import { locateArgs, parseNulPaths, walkCommand } from './locate.js'

const CTX: ToolContext = { dryRun: false, idempotencyKey: undefined, signal: undefined }

const quiet = (): CommandResult => ({ code: 0, stdout: '', timedOut: false, missing: false, denied: false, truncated: false })
const missing = (): CommandResult => ({ ...quiet(), code: null, missing: true })

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'omnis-t411-search-')))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function names(result: ToolResultBody): string[] {
  return ((result.after as { hits?: SearchHit[] } | null)?.hits ?? []).map((hit) => path.basename(hit.path)).sort()
}

/** A runner over a table of binary name to reply. Every call is recorded. */
function scripted(table: Record<string, (args: readonly string[]) => CommandResult>): CommandRunner & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async run(bin, args) {
      calls.push(bin)
      const reply = table[bin]
      return reply ? reply(args) : missing()
    },
  }
}

const nul = (...paths: string[]): string => `${paths.join('\0')}\0`

describe('Linux file listing (plocate, locate, fd, rg)', () => {
  it('builds argv without a shell and escapes the root in the regex', () => {
    expect(locateArgs('/home/a.b/(x)')).toEqual(['-0', '--regex', '^/home/a\\.b/\\(x\\)/'])
    expect(walkCommand('rg', '/r')).toEqual({ bin: 'rg', args: ['--files', '--null', '--hidden', '--no-ignore', '--', '/r'] })
    expect(walkCommand('fdfind', '/r').bin).toBe('fdfind')
    expect(parseNulPaths(nul('/r/a', '/other/b', '/r/a', '/r/c d'), '/r')).toEqual(['/r/a', '/r/c d'])
  })

  it('uses plocate first and does not start a walker when it answers', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'a.txt'), 'x')
      await writeFile(path.join(dir, 'b.md'), 'x')
      const runner = scripted({ plocate: () => ({ ...quiet(), stdout: nul(path.join(dir, 'a.txt'), path.join(dir, 'b.md')) }) })
      const result = await executeSearch({ path: dir, roots: [dir], extension: 'md' }, CTX, createCliHost(runner, 'linux'))
      expect(result.ok).toBe(true)
      expect(names(result)).toEqual(['b.md'])
      expect(runner.calls).toEqual(['plocate'])
    })
  })

  it('falls back to locate when plocate is not installed', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'a.txt'), 'x')
      const runner = scripted({ locate: () => ({ ...quiet(), stdout: nul(path.join(dir, 'a.txt')) }) })
      const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'linux'))
      expect(names(result)).toEqual(['a.txt'])
      expect(runner.calls).toEqual(['plocate', 'locate'])
    })
  })

  it('a stale or missing locate database hands over to a walk', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'fresh.txt'), 'x')
      const runner = scripted({
        plocate: () => ({ ...quiet(), code: 1 }),
        fd: () => missing(),
        fdfind: () => ({ ...quiet(), stdout: nul(path.join(dir, 'fresh.txt')) }),
      })
      const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'linux'))
      expect(names(result)).toEqual(['fresh.txt'])
      expect(runner.calls).toEqual(['plocate', 'locate', 'fd', 'fdfind'])
    })
  })

  it('rg --files is the last resort, and a file deleted since the listing is skipped', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'kept.txt'), 'x')
      const runner = scripted({ rg: () => ({ ...quiet(), stdout: nul(path.join(dir, 'kept.txt'), path.join(dir, 'gone.txt')) }) })
      const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'linux'))
      expect(names(result)).toEqual(['kept.txt'])
    })
  })

  it('no listing tool at all is E_UNSUPPORTED and names what to install', async () => {
    await withDir(async (dir) => {
      const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'linux'))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('plocate')
    })
  })

  it('an author filter is E_UNSUPPORTED on Linux instead of silently matching nothing', async () => {
    await withDir(async (dir) => {
      const runner = scripted({})
      const result = await executeSearch({ path: dir, roots: [dir], author: 'Ada' }, CTX, createCliHost(runner, 'linux'))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('author')
      expect(runner.calls).toEqual([])
    })
  })

  it('a listing that names a file outside the granted root is refused, as with Spotlight', async () => {
    await withDir(async (dir) => {
      const outside = await realpath(await mkdtemp(path.join(os.tmpdir(), 'omnis-t411-out-')))
      try {
        await writeFile(path.join(outside, 'secret.txt'), 'x')
        await mkdir(path.join(dir, 'sub'))
        // The locate answer is filtered to the root, so a symlink is the only way out.
        const { symlink } = await import('node:fs/promises')
        await symlink(path.join(outside, 'secret.txt'), path.join(dir, 'sub', 'link.txt'))
        const runner = scripted({ plocate: () => ({ ...quiet(), stdout: nul(path.join(dir, 'sub', 'link.txt')) }) })
        const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'linux'))
        expect(result.error?.code).toBe('E_DENIED')
      } finally {
        await rm(outside, { recursive: true, force: true })
      }
    })
  })

  it('the Windows adapter does not exist yet: E_UNSUPPORTED', async () => {
    await withDir(async (dir) => {
      const result = await executeSearch({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32'))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
    })
  })

  it('the process runner reports a missing binary instead of throwing', async () => {
    const result = await createProcessRunner().run('omnis-no-such-binary', [], undefined)
    expect(result.missing).toBe(true)
  })
})
