import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createLogger } from '../../../../shared/src/index.js'
import type { ToolContext } from '../../../../shared/src/index.js'
import { createArchiveTool, undoArchive } from './archive-tool.js'
import { parse7zzMembers, withSecret } from './spawn.js'
import type { ArchiveAdapter } from './spawn.js'
import { OmnisError } from '../../../../shared/src/index.js'

const SECRET = 'super-secret-passphrase-value'
const BODY = 'FILEBODY-SENTINEL-9912'
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('files.archive.run', () => {
  it('declares a reversible mutation with dry_run, idempotency, and path escalation', () => {
    const tool = createArchiveTool({ adapter: unusedAdapter() })
    expect(tool.tier).toBe(1)
    expect(tool.dry_run).toBe(true)
    expect(tool.idempotency_key).toBe('files.archive.run')
    expect(tool.rungs).toEqual(['T0'])
    expect(tool.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(tool.args.toJSONSchema()).toMatchObject({ additionalProperties: false })
  })

  it('outside packed file is on source for path_outside_root', () => {
    const tool = createArchiveTool({ adapter: unusedAdapter() })
    const outside = '/outside/packed-file.txt'
    const args = tool.args.parse({
      action: 'create',
      format: 'zip',
      dest: '/granted/out.zip',
      source: [outside],
    }) as Record<string, unknown>
    expect(tool.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(args.source).toEqual([outside])
    expect(args).not.toHaveProperty('sources')
  })

  it('RAR creation reported unsupported', async () => {
    const harness = recordingAdapter(['a.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const result = ToolResultSchema.parse(
      await tool.run(
        {
          action: 'create',
          format: 'rar',
          dest: path.join(dir, 'out.rar'),
          source: [path.join(dir, 'note.txt')],
          passphrase: SECRET,
        },
        live('rar-create'),
      ),
    )
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'RAR creation is unsupported because the RAR format is proprietary. RAR extraction is supported.',
    })
    expect(harness.calls).toEqual([])
    expect(JSON.stringify(result)).not.toContain(SECRET)
    await expect(stat(path.join(dir, 'out.rar'))).rejects.toThrow()
  })

  it('extracts RAR with 7zz', async () => {
    const harness = recordingAdapter(['notes/a.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const archive = path.join(dir, 'photos.rar')
    const destination = path.join(dir, 'out')
    await writeFile(archive, 'not-read')
    await mkdir(destination)
    const result = await tool.run(
      { action: 'extract', format: 'rar', source: archive, destination, passphrase: SECRET },
      live('rar-extract'),
    )
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ engine: '7zz', format: 'rar', encrypted: true })
    expect(harness.calls.map((call) => call.op)).toEqual(['list', 'apply'])
    expect(harness.calls[1]?.argv.join(' ')).toContain('-trar')
    expect(harness.calls[1]?.argv.join(' ')).not.toContain(SECRET)
    expect(harness.calls[1]?.secret).toBe(SECRET)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    await expect(stat(path.join(destination, 'notes', 'a.txt'))).resolves.toBeTruthy()
  })

  it('dry run does not write', async () => {
    const harness = recordingAdapter(['a.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const source = path.join(dir, 'note.txt')
    await writeFile(source, BODY)
    const archive = path.join(dir, 'notes.zip')
    const result = await tool.run(
      { action: 'create', format: 'zip', dest: archive, source: [source], compression_level: 6 },
      dry('dry-zip'),
    )
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    expect(result.undo_handle).toBeNull()
    expect(result.after).toMatchObject({ engine: 'bsdtar', format: 'zip', argv: expect.arrayContaining(['--options', 'compression-level=6']) })
    expect(harness.calls).toEqual([])
    await expect(stat(archive)).rejects.toThrow()
    await expect(stat(path.join(dir, '.omnis-undo'))).rejects.toThrow()
  })

  it('returns E_DENIED when the archive source cannot be read', async () => {
    const harness = recordingAdapter([])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const result = await tool.run(
      {
        action: 'create',
        format: 'zip',
        dest: path.join(dir, 'out.zip'),
        source: [path.join(dir, 'missing.txt')],
      },
      live('missing-source'),
    )
    expect(result.error?.code).toBe('E_DENIED')
    expect(harness.calls).toEqual([])
  })

  it('returns E_PARTIAL when an extract member is missing', async () => {
    const harness = recordingAdapter(['a.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const archive = path.join(dir, 'bundle.tar')
    const destination = path.join(dir, 'out')
    await writeFile(archive, 'not-read')
    await mkdir(destination)
    const result = await tool.run(
      {
        action: 'extract',
        format: 'tar',
        source: archive,
        destination,
        members: ['a.txt', 'b.txt'],
      },
      live('partial-extract'),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_PARTIAL')
    expect(result.undo_handle).toEqual(expect.any(String))
    await expect(stat(path.join(destination, 'a.txt'))).resolves.toBeTruthy()
    await expect(stat(path.join(destination, 'b.txt'))).rejects.toThrow()
    expect(harness.calls.map((call) => call.op)).toEqual(['list', 'apply'])
  })

  it('refuses a listing that escapes the destination', async () => {
    const harness = recordingAdapter(['../escape.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const archive = path.join(dir, 'bundle.zip')
    const destination = path.join(dir, 'out')
    await writeFile(archive, 'not-read')
    await mkdir(destination)
    const outside = path.join(dir, 'escape.txt')
    const result = await tool.run(
      { action: 'extract', format: 'zip', source: archive, destination },
      live('zip-slip'),
    )
    expect(result.error?.code).toBe('E_DENIED')
    expect(harness.calls.map((call) => call.op)).toEqual(['list'])
    await expect(stat(outside)).rejects.toThrow()
  })

  it('does not put passphrases or file bodies in results or logs', async () => {
    const lines: string[] = []
    const harness = recordingAdapter(['a.txt'])
    const dir = await tempDir()
    const tool = createArchiveTool({
      adapter: harness.adapter,
      logger: createLogger((line) => lines.push(line)),
      roots: [dir],
    })
    const source = path.join(dir, 'note.txt')
    await writeFile(source, BODY)
    const archive = path.join(dir, 'secret.7z')
    const result = await tool.run(
      {
        action: 'create',
        format: '7z',
        dest: archive,
        source: [source],
        passphrase: SECRET,
        compression_level: 9,
      },
      live('encrypted-7z'),
    )
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ engine: '7zz', encrypted: true })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(JSON.stringify(result)).not.toContain(BODY)
    expect(lines.join('\n')).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(BODY)
    expect(harness.calls[0]?.argv.join(' ')).not.toContain(SECRET)
    expect(harness.calls[0]?.secret).toBe(SECRET)
    expect(harness.calls[0]?.argv).toContain('-mhe=on')
    const restored = await readFile(source, 'utf8')
    expect(restored).toBe(BODY)
  })

  it('undo restores a replaced archive and a replay does not apply twice', async () => {
    const harness = recordingAdapter([])
    const dir = await tempDir()
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [dir] })
    const source = path.join(dir, 'note.txt')
    const archive = path.join(dir, 'notes.zip')
    await writeFile(source, 'source')
    await writeFile(archive, BODY)
    const ctx = live('once')
    const first = await tool.run({ action: 'create', format: 'zip', dest: archive, source: [source] }, ctx)
    expect(first.ok).toBe(true)
    expect(await readFile(archive, 'utf8')).toBe('archive-bytes')
    const second = await tool.run({ action: 'create', format: 'zip', dest: archive, source: [source] }, ctx)
    expect(second).toEqual(first)
    expect(harness.calls.filter((call) => call.op === 'apply')).toHaveLength(1)
    const undone = await undoArchive(String(first.undo_handle))
    expect(undone.ok).toBe(true)
    expect(await readFile(archive, 'utf8')).toBe(BODY)
    expect(JSON.stringify(first)).not.toContain(BODY)
  })

  it('An archive source outside the granted root returns E_DENIED and the outside file is not read.', async () => {
    const harness = recordingAdapter([])
    const inside = await tempDir()
    const outside = await tempDir()
    const secret = path.join(outside, 'secret.txt')
    await writeFile(secret, BODY)
    const dest = path.join(inside, 'out.zip')
    const tool = createArchiveTool({ adapter: harness.adapter, roots: [inside] })
    const result = await tool.run(
      { action: 'create', format: 'zip', dest, source: [secret] },
      live('outside-source'),
    )
    expect(result.error?.code).toBe('E_DENIED')
    expect(harness.calls).toEqual([])
    expect(JSON.stringify(result)).not.toContain(BODY)
    await expect(stat(dest)).rejects.toThrow()
    expect(await readFile(secret, 'utf8')).toBe(BODY)
  })

  it('keeps the passphrase off the planned argv', () => {
    expect(withSecret(['a', 'archive.7z'], undefined)).toEqual(['a', 'archive.7z'])
    const spawned = withSecret(['a', 'archive.7z'], SECRET)
    expect(spawned.at(-1)).toBe(`-p${SECRET}`)
    expect(['a', 'archive.7z'].join(' ')).not.toContain(SECRET)
  })

  it('parses a 7zz technical listing without treating the archive as a member', () => {
    const stdout = ['Path = secret.7z', 'Type = 7z', 'Path = notes/a.txt', 'Path = notes/b.txt'].join('\n')
    expect(parse7zzMembers(stdout, '/tmp/secret.7z')).toEqual(['notes/a.txt', 'notes/b.txt'])
  })

  it('maps a missing binary to E_UNSUPPORTED', async () => {
    const { createSpawnArchiveAdapter } = await import('./spawn.js')
    const adapter = createSpawnArchiveAdapter({
      run() {
        return Promise.reject(new OmnisError('E_UNSUPPORTED', '7zz is not installed'))
      },
    })
    const listed = await adapter.list(
      { engine: '7zz', command: '7zz', argv: ['l', '-slt', '--', '/tmp/a.7z'], outputs: ['/tmp/a.7z'] },
      undefined,
      undefined,
    )
    expect(listed).toEqual({ ok: false, code: 'E_UNSUPPORTED', explanation: '7zz is not installed' })
  })
})

function live(key: string): ToolContext {
  return { dryRun: false, idempotencyKey: key, signal: undefined }
}

function dry(key: string): ToolContext {
  return { dryRun: true, idempotencyKey: key, signal: undefined }
}

function unusedAdapter(): ArchiveAdapter {
  return {
    list() {
      return Promise.reject(new Error('list should not run'))
    },
    apply() {
      return Promise.reject(new Error('apply should not run'))
    },
  }
}

function recordingAdapter(members: string[]): {
  adapter: ArchiveAdapter
  calls: { op: 'list' | 'apply'; argv: string[]; secret?: string }[]
} {
  const calls: { op: 'list' | 'apply'; argv: string[]; secret?: string }[] = []
  return {
    calls,
    adapter: {
      async list(plan, secret) {
        calls.push({ op: 'list', argv: plan.argv, secret })
        return { ok: true, members }
      },
      async apply(plan, secret) {
        calls.push({ op: 'apply', argv: plan.argv, secret })
        for (const output of plan.outputs) {
          await mkdir(path.dirname(output), { recursive: true })
          await writeFile(output, 'archive-bytes')
        }
        return { ok: true, written: plan.outputs }
      },
    },
  }
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omnis-t112-archive-'))
  dirs.push(dir)
  return dir
}
