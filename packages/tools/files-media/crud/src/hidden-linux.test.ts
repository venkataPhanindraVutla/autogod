import { grantingRoots } from '@omnis/shared/testing/grant'
import { chmod, mkdtemp, mkdir, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ToolResultSchema } from '@omnis/capability-spec'
import type { ToolContext } from '@omnis/shared'
import { afterEach, describe, expect, it } from 'vitest'
import {
  filesPermissions as raw_filesPermissions,
} from './index.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const filesPermissions = grantingRoots(raw_filesPermissions)

const clean: string[] = []
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

let sequence = 0
const live = (): ToolContext => ({ dryRun: false, idempotencyKey: `hidden-${(sequence += 1)}`, signal: undefined })
const parse = ToolResultSchema.parse.bind(ToolResultSchema)

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t411-')))
  clean.push(root)
  const journal = path.join(root, 'journal')
  await mkdir(journal)
  return { root, journal }
}

// On Linux "hidden" is a leading dot (ADR-0010 §7): setting it renames the file and undo renames it back.
describe.skipIf(process.platform !== 'linux')('files.crud.set_permissions hidden flag on Linux', () => {
  it('hides by renaming to a dotfile, reads it back, and undo restores name and mode', async () => {
    const { root, journal } = await fixture()
    const file = path.join(root, 'note.txt')
    await writeFile(file, 'note')
    await chmod(file, 0o644)
    const result = parse(
      await filesPermissions.run(filesPermissions.args.parse({ roots: [root], path: file, mode: '0400', hidden: true, journal_dir: journal }), live()),
    )
    expect(result.ok).toBe(true)
    expect(result.before).toMatchObject({ mode: '0644', hidden: false })
    expect(result.after).toMatchObject({ mode: '0400', hidden: true, path: path.join(root, '.note.txt') })
    expect((await readdir(root)).sort()).toEqual(['.note.txt', 'journal'])
    expect((await stat(path.join(root, '.note.txt'))).mode & 0o777).toBe(0o400)

    const undone = parse(await filesPermissions.run(filesPermissions.args.parse({ roots: [root], journal_dir: journal, undo_handle: result.undo_handle }), live()))
    expect(undone.ok).toBe(true)
    expect((await readdir(root)).sort()).toEqual(['journal', 'note.txt'])
    expect((await stat(file)).mode & 0o777).toBe(0o644)
  })

  it('unhides a dotfile by removing the dot', async () => {
    const { root, journal } = await fixture()
    const file = path.join(root, '.secret')
    await writeFile(file, 'x')
    const result = parse(await filesPermissions.run(filesPermissions.args.parse({ roots: [root], path: file, hidden: false, journal_dir: journal }), live()))
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ hidden: false, path: path.join(root, 'secret') })
    expect((await readdir(root)).sort()).toEqual(['journal', 'secret'])
  })

  it('refuses to replace a file that already has the target name', async () => {
    const { root, journal } = await fixture()
    const file = path.join(root, 'a.txt')
    await writeFile(file, 'a')
    await writeFile(path.join(root, '.a.txt'), 'other')
    const result = parse(await filesPermissions.run(filesPermissions.args.parse({ roots: [root], path: file, hidden: true, journal_dir: journal }), live()))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect((await readdir(root)).sort()).toEqual(['.a.txt', 'a.txt', 'journal'])
  })

  it('dry run plans the change and touches nothing', async () => {
    const { root } = await fixture()
    const file = path.join(root, 'plan.txt')
    await writeFile(file, 'x')
    const result = parse(await filesPermissions.run(filesPermissions.args.parse({ roots: [root], path: file, hidden: true }), { dryRun: true, idempotencyKey: undefined, signal: undefined }))
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ hidden: true })
    expect((await readdir(root)).sort()).toEqual(['journal', 'plan.txt'])
  })
})
