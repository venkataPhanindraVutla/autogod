import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ToolResultSchema } from '@omnis/capability-spec'
import type { ToolContext } from '@omnis/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { parseAttribHidden, readHidden, writeHidden, type HiddenDeps } from './fs-ops.js'
import { executePermissions } from './index.js'
import { PermissionArgsSchema } from './schema.js'

const clean: string[] = []
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t401-crud-')))
  clean.push(root)
  await mkdir(path.join(root, 'journal'))
  return root
}

/** A fake `attrib`: tracks the H flag and prints in the real column format. */
function fakeAttrib(initial: boolean): HiddenDeps & { calls: string[][]; state: { hidden: boolean } } {
  const state = { hidden: initial }
  const calls: string[][] = []
  return {
    os: 'win32',
    calls,
    state,
    async exec(command, args) {
      calls.push([command, ...args])
      if (command !== 'attrib') throw new Error('unexpected command')
      if (args[0] === '+h') state.hidden = true
      else if (args[0] === '-h') state.hidden = false
      else return `A    ${state.hidden ? 'H' : ' '}        C:\\Users\\a\\note.txt\r\n`
      return ''
    },
  }
}

describe('hidden flag on Windows (attrib)', () => {
  it('parses the attribute column and ignores letters inside the path', () => {
    expect(parseAttribHidden('A    H        C:\\x\\y.txt\r\n')).toBe(true)
    expect(parseAttribHidden('A                C:\\x\\H y.txt\r\n')).toBe(false)
    expect(parseAttribHidden('A  SH        \\\\server\\share\\f.txt')).toBe(true)
    expect(parseAttribHidden('File not found - x')).toBeNull()
    expect(parseAttribHidden('')).toBeNull()
  })

  it('reads and writes through attrib +h and -h without moving the file', async () => {
    const deps = fakeAttrib(false)
    expect(await readHidden('C:\\f', undefined, deps)).toBe(false)
    expect(await writeHidden('C:\\f', true, undefined, deps)).toBe('C:\\f')
    expect(deps.calls.at(-1)).toEqual(['attrib', '+h', 'C:\\f'])
    expect(await readHidden('C:\\f', undefined, deps)).toBe(true)
    await writeHidden('C:\\f', false, undefined, deps)
    expect(deps.calls.at(-1)).toEqual(['attrib', '-h', 'C:\\f'])
  })

  it('set_permissions hides, reads back, and undo restores the flag', async () => {
    const root = await scratch()
    const file = path.join(root, 'note.txt')
    await writeFile(file, 'x')
    const deps = fakeAttrib(false)
    const ctx: ToolContext = { dryRun: false, idempotencyKey: 'k1', signal: undefined }
    const journal_dir = path.join(root, 'journal')
    const result = ToolResultSchema.parse(
      await executePermissions(PermissionArgsSchema.parse({ roots: [root], path: file, hidden: true, journal_dir }), ctx, deps),
    )
    expect(result.ok).toBe(true)
    expect(result.before).toMatchObject({ hidden: false })
    expect(result.after).toMatchObject({ hidden: true })
    expect(deps.state.hidden).toBe(true)
    const undone = ToolResultSchema.parse(
      await executePermissions(PermissionArgsSchema.parse({ roots: [root], journal_dir, undo_handle: result.undo_handle }), ctx, deps),
    )
    expect(undone.ok).toBe(true)
    expect(deps.state.hidden).toBe(false)
  })

  it('an attrib that fails is reported, not faked', async () => {
    const root = await scratch()
    const file = path.join(root, 'a.txt')
    await writeFile(file, 'x')
    const deps: HiddenDeps = {
      os: 'win32',
      async exec(_command, args) {
        if (args[0] === '+h') throw new Error('Access denied')
        return 'A             C:\\a.txt'
      },
    }
    const result = ToolResultSchema.parse(
      await executePermissions(
        PermissionArgsSchema.parse({ roots: [root], path: file, hidden: true, journal_dir: path.join(root, 'journal') }),
        { dryRun: false, idempotencyKey: 'k2', signal: undefined },
        deps,
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })

  it('an unreadable attribute column is E_UNSUPPORTED for a hidden change', async () => {
    const root = await scratch()
    const file = path.join(root, 'a.txt')
    await writeFile(file, 'x')
    const deps: HiddenDeps = { os: 'win32', exec: async () => 'garbage' }
    const result = ToolResultSchema.parse(
      await executePermissions(
        PermissionArgsSchema.parse({ roots: [root], path: file, hidden: true, journal_dir: root }),
        { dryRun: true, idempotencyKey: undefined, signal: undefined },
        deps,
      ),
    )
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('hidden')
  })
})
