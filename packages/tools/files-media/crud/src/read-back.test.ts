import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// The OS ignores the chmod, so the read-back sees the old mode.
vi.mock('./fs-ops.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('./fs-ops.js')>()), chmod: async () => undefined }))

const { filesPermissions } = await import('./index.js')

const clean: string[] = []
afterEach(async () => {
  await Promise.all(clean.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('T-023b set_permissions read-back', () => {
  it('a mode that did not take is E_PARTIAL and the result shows the actual mode', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'omnis-t023b-'))
    clean.push(root)
    const file = path.join(root, 'note.txt')
    await writeFile(file, 'note')
    await chmod(file, 0o644)
    const result = await filesPermissions.run(
      filesPermissions.args.parse({ roots: [root], path: file, mode: '0400', journal_dir: root }),
      { dryRun: false, idempotencyKey: 'k-023b', signal: undefined },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.before).toMatchObject({ mode: '0644' })
    expect(result.after).toMatchObject({ mode: '0644' })
  })
})
