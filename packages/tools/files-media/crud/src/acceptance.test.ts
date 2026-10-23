import { grantingRoots } from '@omnis/shared/testing/grant'
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ToolResultSchema } from '@omnis/capability-spec'
import type { ToolContext } from '@omnis/shared'
import { afterEach, describe, expect, it } from 'vitest'
import {
  filesCrud as raw_filesCrud,
  filesCrudCapability,
  filesPermissions as raw_filesPermissions,
  filesPermissionsCapability,
  filesRenameBatch as raw_filesRenameBatch,
  filesRenameBatchCapability,
  tapLogs,
} from './index.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const filesCrud = grantingRoots(raw_filesCrud)
const filesPermissions = grantingRoots(raw_filesPermissions)
const filesRenameBatch = grantingRoots(raw_filesRenameBatch)

const clean: string[] = []

afterEach(async () => {
  await Promise.all(clean.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture(): Promise<{
  root: string
  outside: string
  journal: string
  trash: string
  names: string
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'omnis-t111-'))
  const outside = await mkdtemp(path.join(tmpdir(), 'omnis-t111-out-'))
  clean.push(root, outside)
  const journal = path.join(root, 'journal')
  const trash = path.join(root, 'trash')
  const names = path.join(root, 'names')
  await mkdir(journal)
  await mkdir(trash)
  await mkdir(names)
  return { root, outside, journal, trash, names }
}

let sequence = 0
function key(label: string): string {
  sequence += 1
  return `${label}-${sequence}`
}

function live(id: string): ToolContext {
  return { dryRun: false, idempotencyKey: id, signal: undefined }
}

function dry(): ToolContext {
  return { dryRun: true, idempotencyKey: undefined, signal: undefined }
}

async function namesOf(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort()
}

describe('T-111 files crud and rename', () => {
  it('capabilities declare tier, dry_run, idempotency, and path_outside_root', () => {
    for (const capability of [filesCrudCapability, filesRenameBatchCapability, filesPermissionsCapability]) {
      expect(capability.tier).toBe(1)
      expect(capability.rungs).toEqual(['T0'])
      expect(capability.dry_run).toBe(true)
      expect(capability.idempotency_key).toBe(`${capability.id}:declared`)
      expect(capability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    }
    expect(filesCrud.id).toBe('files.crud.run')
    expect(filesRenameBatch.id).toBe('files.crud.rename_batch')
    expect(filesPermissions.id).toBe('files.crud.set_permissions')
  })

  it('batch rename shows a preview before apply', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'shot1.png'), 'one')
    await writeFile(path.join(names, 'shot2.png'), 'two')
    const args = filesRenameBatch.args.parse({
      roots: [root],
      path: names,
      journal_dir: journal,
      rule: { template: 'Screen_2026_{index}{ext}', pad: 2, start: 1 },
    })
    const preview = await filesRenameBatch.run(args, dry())
    expect(ToolResultSchema.parse(preview)).toMatchObject({
      ok: true,
      dry_run: true,
      undo_handle: null,
      after: {
        plan: [
          { from: 'shot1.png', to: 'Screen_2026_01.png' },
          { from: 'shot2.png', to: 'Screen_2026_02.png' },
        ],
      },
    })
    expect(await namesOf(names)).toEqual(['shot1.png', 'shot2.png'])
    const applyKey = key('apply')
    const applied = await filesRenameBatch.run(args, live(applyKey))
    expect(applied.ok).toBe(true)
    expect(applied.dry_run).toBe(false)
    expect(applied.undo_handle).toMatch(/^undo_/)
    expect(await namesOf(names)).toEqual(['Screen_2026_01.png', 'Screen_2026_02.png'])
    const again = await filesRenameBatch.run(args, live(applyKey))
    expect(again.undo_handle).toBe(applied.undo_handle)
    expect(await namesOf(names)).toEqual(['Screen_2026_01.png', 'Screen_2026_02.png'])
  })

  it('undo restores names', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'shot1.png'), 'one')
    await writeFile(path.join(names, 'shot2.png'), 'two')
    const args = filesRenameBatch.args.parse({
      roots: [root],
      path: names,
      journal_dir: journal,
      rule: { template: 'Screen_2026_{index}{ext}', pad: 2 },
    })
    const applied = await filesRenameBatch.run(args, live(key('apply')))
    expect(applied.ok).toBe(true)
    const undoArgs = filesRenameBatch.args.parse({
      roots: [root],
      path: names,
      journal_dir: journal,
      undo_handle: applied.undo_handle,
    })
    const preview = await filesRenameBatch.run(undoArgs, dry())
    expect(preview.dry_run).toBe(true)
    expect(await namesOf(names)).toEqual(['Screen_2026_01.png', 'Screen_2026_02.png'])
    const restored = await filesRenameBatch.run(undoArgs, live(key('undo')))
    expect(restored.ok).toBe(true)
    expect(await namesOf(names)).toEqual(['shot1.png', 'shot2.png'])
    expect(await readFile(path.join(names, 'shot1.png'), 'utf8')).toBe('one')
  })

  it('path outside granted roots is tier 3', async () => {
    expect(filesCrudCapability.tier_escalation).toContainEqual({ trigger: 'path_outside_root', raise_to: 3 })
    expect(filesRenameBatchCapability.tier_escalation).toContainEqual({ trigger: 'path_outside_root', raise_to: 3 })
    expect(filesPermissionsCapability.tier_escalation).toContainEqual({ trigger: 'path_outside_root', raise_to: 3 })
    const { root, outside, journal, names } = await fixture()
    const secret = path.join(outside, 'secret.txt')
    await writeFile(secret, 'keep')
    const escaped = path.join(root, '..', path.basename(outside), 'secret.txt')
    const renamed = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: escaped,
        journal_dir: journal,
        rule: { prefix: 'x_' },
      }),
      live(key('escape')),
    )
    expect(renamed.ok).toBe(false)
    expect(renamed.error?.code).toBe('E_DENIED')
    expect(await readFile(secret, 'utf8')).toBe('keep')
    expect(await namesOf(names)).toEqual([])
  })

  it('a directory symlink to an outside directory returns E_DENIED and does not rename', async () => {
    const { root, outside, journal, names } = await fixture()
    const secret = path.join(outside, 'secret.txt')
    await writeFile(secret, 'keep')
    await symlink(outside, path.join(names, 'alias'))
    const result = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: path.join(names, 'alias'),
        journal_dir: journal,
        rule: { prefix: 'x_' },
      }),
      live(key('dirlink')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).not.toContain('keep')
    expect(await namesOf(outside)).toEqual(['secret.txt'])
    expect(await readFile(secret, 'utf8')).toBe('keep')
  })

  it('trash outside the fixture root returns E_DENIED and does not mutate', async () => {
    const { root, outside, journal, trash, names } = await fixture()
    const inside = path.join(names, 'note.txt')
    const secret = path.join(outside, 'secret.txt')
    await writeFile(inside, 'note')
    await writeFile(secret, 'keep')
    const denied = await filesCrud.run(
      filesCrud.args.parse({
        roots: [root],
        action: 'trash',
        paths: [inside, secret],
        trash_dir: trash,
        journal_dir: journal,
      }),
      live(key('trash-out')),
    )
    expect(denied.ok).toBe(false)
    expect(denied.error?.code).toBe('E_DENIED')
    expect(await readFile(inside, 'utf8')).toBe('note')
    expect(await readFile(secret, 'utf8')).toBe('keep')
    expect(await namesOf(trash)).toEqual([])
  })

  it('dry_run does not mutate', async () => {
    const { root, journal, trash, names } = await fixture()
    const file = path.join(names, 'note.txt')
    await writeFile(file, 'note')
    await chmod(file, 0o644)
    const trashed = await filesCrud.run(
      filesCrud.args.parse({
        roots: [root],
        action: 'trash',
        path: file,
        trash_dir: trash,
        journal_dir: journal,
      }),
      dry(),
    )
    expect(trashed.dry_run).toBe(true)
    expect(await readFile(file, 'utf8')).toBe('note')
    const mode = await filesPermissions.run(
      filesPermissions.args.parse({
        roots: [root],
        path: file,
        mode: '0400',
        journal_dir: journal,
      }),
      dry(),
    )
    expect(mode.dry_run).toBe(true)
    expect(mode.after).toMatchObject({ mode: '0400' })
    expect((await stat(file)).mode & 0o777).toBe(0o644)
  })

  it('date_taken in a rename template returns E_UNSUPPORTED and does not rename', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'pic.jpg'), 'jpeg')
    const result = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: names,
        journal_dir: journal,
        rule: { template: '{date_taken}{ext}' },
      }),
      live(key('exif')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(await namesOf(names)).toEqual(['pic.jpg'])
  })

  it('rename in a read-only directory returns E_DENIED and does not change names', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'a.txt'), 'a')
    await chmod(names, 0o555)
    try {
      const result = await filesRenameBatch.run(
        filesRenameBatch.args.parse({
          roots: [root],
          path: names,
          journal_dir: journal,
          rule: { prefix: 'x_' },
        }),
        live(key('ro')),
      )
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_DENIED')
    } finally {
      await chmod(names, 0o755)
    }
    expect(await namesOf(names)).toEqual(['a.txt'])
  })

  it('symlink chmod does not change the outside target', async () => {
    const { root, outside, journal, names } = await fixture()
    const secret = path.join(outside, 'secret.txt')
    await writeFile(secret, 'keep')
    await chmod(secret, 0o644)
    await symlink(secret, path.join(names, 'link'))
    const result = await filesPermissions.run(
      filesPermissions.args.parse({
        roots: [root],
        path: path.join(names, 'link'),
        mode: '0000',
        journal_dir: journal,
      }),
      live(key('link')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect((await stat(secret)).mode & 0o777).toBe(0o644)
    expect(await readFile(secret, 'utf8')).toBe('keep')
  })

  it('live rename without an idempotency key is refused', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'a.txt'), 'a')
    const result = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: names,
        journal_dir: journal,
        rule: { prefix: 'x_' },
      }),
      { dryRun: false, idempotencyKey: undefined, signal: undefined },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('a mutation requires an idempotency key on the call')
    expect(await namesOf(names)).toEqual(['a.txt'])
  })

  it('secrets never appear in logs or errors', async () => {
    const { root, outside, journal, names } = await fixture()
    const secret = 'sk-supersecretvalue'
    const lines: string[] = []
    const stop = tapLogs((line) => lines.push(line))
    try {
      const written = await filesCrud.run(
        filesCrud.args.parse({
          roots: [root],
          action: 'write',
          path: path.join(names, 'body.txt'),
          content: secret,
          journal_dir: journal,
        }),
        live(key('write')),
      )
      expect(written.ok).toBe(true)
      expect(JSON.stringify(written)).not.toContain(secret)
      const read = await filesCrud.run(
        filesCrud.args.parse({
          roots: [root],
          action: 'read',
          path: path.join(names, 'body.txt'),
          include_body: true,
        }),
        live(key('read')),
      )
      expect(read.ok).toBe(true)
      expect(read.after).toMatchObject({ content: secret })
      const denied = await filesCrud.run(
        filesCrud.args.parse({
          roots: [root],
          action: 'write',
          path: path.join(outside, 'nope.txt'),
          content: secret,
          journal_dir: journal,
        }),
        live(key('deny')),
      )
      expect(denied.ok).toBe(false)
      expect(JSON.stringify(denied)).not.toContain(secret)
      expect(lines.join('\n')).not.toContain(secret)
    } finally {
      stop()
    }
  })

  // `hidden` is chflags on macOS only until the Linux and Windows adapters land (T-411, T-401).
  it.skipIf(process.platform !== 'darwin')('trash and permission undo restore the previous file', async () => {
    const { root, journal, trash, names } = await fixture()
    const file = path.join(names, 'note.txt')
    await writeFile(file, 'note')
    await chmod(file, 0o644)
    const mode = await filesPermissions.run(
      filesPermissions.args.parse({
        roots: [root],
        path: file,
        mode: '0400',
        hidden: true,
        journal_dir: journal,
      }),
      live(key('mode')),
    )
    expect(mode.ok).toBe(true)
    expect((await stat(file)).mode & 0o777).toBe(0o400)
    const modeUndo = await filesPermissions.run(
      filesPermissions.args.parse({
        roots: [root],
        journal_dir: journal,
        undo_handle: mode.undo_handle,
      }),
      live(key('mode-undo')),
    )
    expect(modeUndo.ok).toBe(true)
    expect((await stat(file)).mode & 0o777).toBe(0o644)
    const trashed = await filesCrud.run(
      filesCrud.args.parse({
        roots: [root],
        action: 'trash',
        path: file,
        trash_dir: trash,
        journal_dir: journal,
      }),
      live(key('trash')),
    )
    expect(trashed.ok).toBe(true)
    await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
    const restored = await filesCrud.run(
      filesCrud.args.parse({
        roots: [root],
        action: 'undo',
        undo_handle: trashed.undo_handle,
        journal_dir: journal,
      }),
      live(key('trash-undo')),
    )
    expect(restored.ok).toBe(true)
    expect(await readFile(file, 'utf8')).toBe('note')
  })

  it('regex replace then prefix and suffix are previewed without renaming', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'report.txt'), 'body')
    const preview = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: names,
        journal_dir: journal,
        rule: { pattern: 'report', replacement: 'notes', prefix: 'pre_', suffix: '_suf' },
      }),
      dry(),
    )
    expect(preview.after).toEqual({ plan: [{ from: 'report.txt', to: 'pre_notes_suf.txt' }] })
    expect(await namesOf(names)).toEqual(['report.txt'])
  })

  it('a colliding rename is refused before any name changes', async () => {
    const { root, journal, names } = await fixture()
    await writeFile(path.join(names, 'a.png'), 'a')
    await writeFile(path.join(names, 'b.png'), 'b')
    const result = await filesRenameBatch.run(
      filesRenameBatch.args.parse({
        roots: [root],
        path: names,
        journal_dir: journal,
        rule: { template: 'same{ext}' },
      }),
      live(key('collide')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(await namesOf(names)).toEqual(['a.png', 'b.png'])
  })

  it('glob paths are not expanded', async () => {
    const { root, journal, trash, names } = await fixture()
    await writeFile(path.join(names, 'note.txt'), 'note')
    const result = await filesCrud.run(
      filesCrud.args.parse({
        roots: [root],
        action: 'trash',
        path: path.join(names, '*'),
        trash_dir: trash,
        journal_dir: journal,
      }),
      live(key('glob')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(await readFile(path.join(names, 'note.txt'), 'utf8')).toBe('note')
  })

  it('ACL edits are refused and the mode stays unchanged', async () => {
    const { root, journal, names } = await fixture()
    const file = path.join(names, 'note.txt')
    await writeFile(file, 'note')
    await chmod(file, 0o644)
    const result = await filesPermissions.run(
      filesPermissions.args.parse({
        roots: [root],
        path: file,
        mode: '0400',
        acl: 'user deny write',
        journal_dir: journal,
      }),
      live(key('acl')),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect((await stat(file)).mode & 0o777).toBe(0o644)
  })
})
