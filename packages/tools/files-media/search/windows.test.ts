import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HelperCall } from '../../../shared/src/platform/index.js'
import type { ToolContext, ToolResultBody } from './deps.js'
import { type SearchHit } from './execute.js'
import { executeGranted } from './search-test-support.js'
import { createCliHost, type CommandResult, type CommandRunner } from './host.js'
import { everythingArgs, helperSearchParams, isUnderRoot, parseWindowsPaths } from './windows.js'

const CTX: ToolContext = { dryRun: false, idempotencyKey: undefined, signal: undefined }

const quiet = (): CommandResult => ({ code: 0, stdout: '', timedOut: false, missing: false, denied: false, truncated: false })
const missing = (): CommandResult => ({ ...quiet(), code: null, missing: true })

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'omnis-t401-search-')))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function names(result: ToolResultBody): string[] {
  return ((result.after as { hits?: SearchHit[] } | null)?.hits ?? []).map((hit) => path.basename(hit.path)).sort()
}

function scripted(table: Record<string, (args: readonly string[]) => CommandResult>): CommandRunner & { calls: Array<{ bin: string; args: readonly string[] }> } {
  const calls: Array<{ bin: string; args: readonly string[] }> = []
  return {
    calls,
    async run(bin, args) {
      calls.push({ bin, args })
      const reply = table[bin]
      return reply ? reply(args) : missing()
    },
  }
}

function fakeHelper(reply: (params: Record<string, string>) => Awaited<ReturnType<HelperCall>>): HelperCall & { calls: Array<{ method: string; params: Record<string, string> }> } {
  const calls: Array<{ method: string; params: Record<string, string> }> = []
  const call: HelperCall = async (method, params) => {
    calls.push({ method, params })
    return reply(params)
  }
  return Object.assign(call, { calls })
}

const lines = (...entries: string[]): string => `${entries.join('\r\n')}\r\n`
const nul = (...entries: string[]): string => `${entries.join('\0')}\0`

describe('Windows path handling', () => {
  it('compares case-insensitively with either separator, strictly under the root', () => {
    expect(isUnderRoot('C:\\Users\\A\\Docs\\x.txt', 'c:/users/a/docs')).toBe(true)
    expect(isUnderRoot('C:\\Users\\A\\Docs-old\\x.txt', 'C:\\Users\\A\\Docs')).toBe(false)
    expect(isUnderRoot('C:\\Users\\A\\Docs', 'C:\\Users\\A\\Docs\\')).toBe(false)
  })

  it('parses es.exe lines and rg NUL output, drops other roots, and de-duplicates by case', () => {
    const root = 'C:\\Work'
    expect(parseWindowsPaths(lines('C:\\Work\\a.txt', 'c:\\work\\A.TXT', 'D:\\Other\\b.txt', '', 'C:\\Work\\sub\\c d.md'), root)).toEqual([
      'C:\\Work\\a.txt',
      'C:\\Work\\sub\\c d.md',
    ])
    expect(parseWindowsPaths(nul('C:\\Work\\x.md', 'C:\\Elsewhere\\y.md'), root)).toEqual(['C:\\Work\\x.md'])
  })

  it('builds the es.exe argv without a shell and the helper params as strings', () => {
    expect(everythingArgs('C:\\Work\\')).toEqual(['-n', '50001', '/a-d', 'C:\\Work\\'])
    expect(helperSearchParams('C:\\Work', { path: 'C:\\Work', extension: 'md', min_bytes: 5 } as never)).toEqual({
      root: 'C:\\Work',
      limit: '50000',
      extension: 'md',
      min_bytes: '5',
    })
  })
})

describe('Windows file listing (es.exe, Windows Search helper, rg)', () => {
  it('uses es.exe first and starts neither the helper nor rg when it answers', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'a.txt'), 'x')
      await writeFile(path.join(dir, 'b.md'), 'x')
      const runner = scripted({ 'es.exe': () => ({ ...quiet(), stdout: lines(path.join(dir, 'a.txt'), path.join(dir, 'b.md')) }) })
      const helper = fakeHelper(() => ({ ok: true, after: { files: [] } }))
      const result = await executeGranted({ path: dir, roots: [dir], extension: 'md' }, CTX, createCliHost(runner, 'win32', helper))
      expect(result.ok).toBe(true)
      expect(names(result)).toEqual(['b.md'])
      expect(runner.calls.map((call) => call.bin)).toEqual(['es.exe'])
      expect(runner.calls[0]?.args).toEqual(everythingArgs(dir))
      expect(helper.calls).toEqual([])
    })
  })

  it('falls back to Windows Search through the helper when es.exe is not installed', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'a.txt'), 'x')
      const runner = scripted({})
      const helper = fakeHelper(() => ({ ok: true, after: { files: [path.join(dir, 'a.txt'), path.join(dir, 'gone.txt')], truncated: false } }))
      const result = await executeGranted({ path: dir, roots: [dir], extension: 'txt' }, CTX, createCliHost(runner, 'win32', helper))
      expect(names(result)).toEqual(['a.txt'])
      expect(helper.calls).toEqual([{ method: 'search.query', params: { root: dir, limit: '50000', extension: 'txt' } }])
      expect(runner.calls.map((call) => call.bin)).toEqual(['es.exe'])
    })
  })

  it('an empty or failed index answer is checked by an rg walk, and the walk is final', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'fresh.txt'), 'x')
      const runner = scripted({ 'es.exe': () => ({ ...quiet(), code: 8 }), rg: () => ({ ...quiet(), stdout: nul(path.join(dir, 'fresh.txt')) }) })
      const helper = fakeHelper(() => ({ ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'Windows Search is not running' } }))
      const result = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'win32', helper))
      expect(names(result)).toEqual(['fresh.txt'])
      expect(runner.calls.map((call) => call.bin)).toEqual(['es.exe', 'rg'])
      expect(runner.calls[1]?.args).toEqual(['--files', '--null', '--hidden', '--no-ignore', '--', dir])
    })
  })

  it('an index that answered empty is a final empty answer when no walker exists', async () => {
    await withDir(async (dir) => {
      const result = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32', fakeHelper(() => ({ ok: true, after: { files: [] } }))))
      expect(result.ok).toBe(true)
      expect(names(result)).toEqual([])
    })
  })

  it('no tool at all is E_UNSUPPORTED and names what to install', async () => {
    await withDir(async (dir) => {
      const result = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32'))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('es.exe')
      expect(result.error?.explanation).toContain('ripgrep')
    })
  })

  it('a truncated helper answer is E_PARTIAL, not a silent cut', async () => {
    await withDir(async (dir) => {
      const helper = fakeHelper(() => ({ ok: true, after: { files: [path.join(dir, 'a.txt')], truncated: true } }))
      const result = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32', helper))
      expect(result.error?.code).toBe('E_PARTIAL')
    })
  })

  it('a helper denial and a timeout pass through', async () => {
    await withDir(async (dir) => {
      const denied = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32', fakeHelper(() => ({ ok: false, failure: { code: 'E_DENIED', explanation: 'x' } }))))
      expect(denied.error?.code).toBe('E_DENIED')
      const slow = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(scripted({}), 'win32', fakeHelper(() => ({ ok: false, failure: { code: 'E_TIMEOUT', explanation: 'x' } }))))
      expect(slow.error?.code).toBe('E_TIMEOUT')
    })
  })

  it('an author filter is E_UNSUPPORTED on Windows and starts nothing', async () => {
    await withDir(async (dir) => {
      const runner = scripted({})
      const helper = fakeHelper(() => ({ ok: true, after: { files: [] } }))
      const result = await executeGranted({ path: dir, roots: [dir], author: 'Ada' }, CTX, createCliHost(runner, 'win32', helper))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('author')
      expect(runner.calls).toEqual([])
      expect(helper.calls).toEqual([])
    })
  })

  it('an index entry that is a directory is skipped', async () => {
    await withDir(async (dir) => {
      await writeFile(path.join(dir, 'f.txt'), 'x')
      const runner = scripted({ 'es.exe': () => ({ ...quiet(), stdout: lines(dir + path.sep + 'f.txt', dir + path.sep + 'sub') }) })
      const result = await executeGranted({ path: dir, roots: [dir] }, CTX, createCliHost(runner, 'win32'))
      expect(names(result)).toEqual(['f.txt'])
    })
  })
})
