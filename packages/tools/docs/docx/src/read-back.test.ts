import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { grantingRoots } from '@omnis/shared/testing/grant'
import { afterEach, describe, expect, it, vi } from 'vitest'

const state = { corrupt: false, skew: false }

// After the commit the on-disk bytes differ (create) or read back with other paragraphs (edit).
vi.mock('./versioning.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./versioning.js')>()
  return {
    ...original,
    commitWrite: async (...args: Parameters<typeof original.commitWrite>) => {
      const committed = await original.commitWrite(...args)
      if (state.corrupt) await writeFile(args[0], 'not a docx')
      if (state.skew) state.corrupt = false
      return committed
    },
  }
})
vi.mock('./read.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./read.js')>()
  let calls = 0
  return {
    ...original,
    readDocx: async (...args: Parameters<typeof original.readDocx>) => {
      const snapshot = await original.readDocx(...args)
      if (!state.skew) return snapshot
      calls += 1
      // call 1 is the planned edit, call 2 the read-back
      return calls % 2 === 0 ? { ...snapshot, paragraphs: [...snapshot.paragraphs, 'extra'] } : snapshot
    },
  }
})

const tools = await import('./index.js')
// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const docsDocxCreate = grantingRoots(tools.docsDocxCreate)
const docsDocxEdit = grantingRoots(tools.docsDocxEdit)

const clean: string[] = []
afterEach(async () => {
  state.corrupt = false
  state.skew = false
  await Promise.all(clean.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})
let n = 0
const live = () => ({ dryRun: false, idempotencyKey: `t023b-${(n += 1)}`, signal: undefined })

describe('T-023b docx read-back', () => {
  it('create: a file that differs from what was written is E_PARTIAL with the actual state', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t023b-docx-')))
    clean.push(root)
    const file = path.join(root, 'a.docx')
    state.corrupt = true
    const result = await docsDocxCreate.run(
      docsDocxCreate.args.parse({ roots: [root], path: file, blocks: [{ type: 'paragraph', runs: [{ text: 'hi' }] }] }),
      live(),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.before).toMatchObject({ path: file, exists: false })
    const onDisk = await readFile(file)
    expect(result.after).toMatchObject({ path: file })
    expect((result.after as { sha256: string }).sha256).toHaveLength(64)
    expect(onDisk.toString()).toBe('not a docx')
  })

  it('edit: paragraphs that read back differently are E_PARTIAL with before and after counts', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t023b-docx-')))
    clean.push(root)
    const file = path.join(root, 'b.docx')
    const made = await docsDocxCreate.run(
      docsDocxCreate.args.parse({ roots: [root], path: file, blocks: [{ type: 'paragraph', runs: [{ text: 'one' }] }] }),
      live(),
    )
    expect(made.ok).toBe(true)
    state.skew = true
    const result = await docsDocxEdit.run(
      docsDocxEdit.args.parse({ roots: [root], path: file, operations: [{ op: 'find_replace', find: 'one', replace: 'two' }] }),
      live(),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.before).toMatchObject({ path: file, paragraphs: expect.any(Number) })
    expect(result.after).toMatchObject({ path: file, paragraphs: expect.any(Number) })
    expect((result.after as { paragraphs: number }).paragraphs).toBe((result.before as { paragraphs: number }).paragraphs + 1)
  })
})
