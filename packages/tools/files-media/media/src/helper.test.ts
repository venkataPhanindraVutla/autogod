import { chmod, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createRemoveBackgroundTool } from './bg-remove.js'
import { createCaptureTool } from './capture.js'
import { createProcessHelperClient } from './helper-client.js'
import type { HelperClient } from './helper-client.js'
import { undoMedia } from './index.js'
import { createRecordTool } from './record.js'
import { cleanup, dry, fakeExecutor, fakeRecorder, live, ok, tempRoot } from './testing/fakes.js'
import { buildHelperForTest } from './testing/helper-binary.js'

// T-300. The real helper binary in fixture mode only: no Vision request, no screen, no network.
const dirs: string[] = []
const parse = ToolResultSchema.parse.bind(ToolResultSchema)
let binary = ''

// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (process.platform !== 'darwin') return
  binary = await buildHelperForTest()
}, 240_000)
afterEach(() => cleanup(dirs))

async function fixtureHelper(root: string, fixtures: { vision?: unknown; permissions?: Record<string, string> }): Promise<HelperClient> {
  const env: Record<string, string> = {}
  if (fixtures.vision !== undefined) {
    env.OMNIS_VISION_FIXTURE = path.join(root, 'vision.json')
    await writeFile(env.OMNIS_VISION_FIXTURE, JSON.stringify(fixtures.vision))
  }
  if (fixtures.permissions) {
    env.OMNIS_PERMISSION_FIXTURE = path.join(root, 'permissions.json')
    await writeFile(env.OMNIS_PERMISSION_FIXTURE, JSON.stringify(fixtures.permissions))
  }
  return createProcessHelperClient({ binary, env, timeoutMs: 30_000 })
}

const GRANTED = { accessibility: 'granted', screen_recording: 'granted', microphone: 'granted', automation: 'granted' }

describe.skipIf(process.platform !== 'darwin')('Background removal runs locally (helper fixture test; no network call possible from the path)', () => {
  async function setup(vision: unknown) {
    const root = await tempRoot(dirs)
    const source = path.join(root, 'portrait.jpg')
    await writeFile(source, 'JPEG-BYTES')
    const helper = await fixtureHelper(root, { vision })
    return { root, source, tool: createRemoveBackgroundTool({ helper, roots: [root] }) }
  }

  it('writes a PNG with an alpha channel through the helper and reads it back', async () => {
    const { root, source, tool } = await setup({ macos_major: 14, subject: true })
    const result = parse(await tool.run({ source }, live()))
    expect(result.ok).toBe(true)
    const dest = path.join(root, 'portrait-cutout.png')
    const png = await readFile(dest)
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    expect(png[25]).toBe(6) // IHDR colour type 6: RGBA, so the cut-out has alpha
    expect(result.after).toMatchObject({ dest, format: 'png', has_alpha: true, bytes: png.length, engine: 'vision-fixture' })
    expect(await readFile(source, 'utf8')).toBe('JPEG-BYTES')
    await undoMedia(result.undo_handle as string)
    await expect(stat(dest)).rejects.toThrow()
  })

  it('macOS older than 14 is E_UNSUPPORTED and writes nothing (no network fallback)', async () => {
    const { root, source, tool } = await setup({ macos_major: 13, subject: true })
    const result = parse(await tool.run({ source }, live()))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('macOS 14')
    expect((await readdir(root)).filter((name) => !name.startsWith('.'))).toEqual(['portrait.jpg', 'vision.json'])
  })

  it('an image with no subject is E_UNSUPPORTED and leaves no output', async () => {
    const { root, source, tool } = await setup({ macos_major: 15, subject: false })
    const result = parse(await tool.run({ source }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('no foreground subject')
    await expect(stat(path.join(root, 'portrait-cutout.png'))).rejects.toThrow()
  })

  it('dry run checks the helper and writes nothing', async () => {
    const { root, source, tool } = await setup({ macos_major: 14, subject: true })
    const result = parse(await tool.run({ source }, dry()))
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    await expect(stat(path.join(root, 'portrait-cutout.png'))).rejects.toThrow()
  })

  it('does not overwrite an existing cut-out without the flag, and the output must be PNG', async () => {
    const { root, source, tool } = await setup({ macos_major: 14, subject: true })
    const taken = path.join(root, 'cut.png')
    await writeFile(taken, 'KEEP')
    const refused = parse(await tool.run({ source, dest: taken }, live('1')))
    expect(refused.error?.code).toBe('E_DENIED')
    expect(await readFile(taken, 'utf8')).toBe('KEEP')
    const jpeg = parse(await tool.run({ source, dest: path.join(root, 'cut.jpg') }, live('2')))
    expect(jpeg.error?.code).toBe('E_UNSUPPORTED')
    const replaced = parse(await tool.run({ source, dest: taken, overwrite: true }, live('3')))
    expect(replaced.ok).toBe(true)
    await undoMedia(replaced.undo_handle as string)
    expect(await readFile(taken, 'utf8')).toBe('KEEP')
  })

  it('a path outside the granted roots is E_DENIED before the helper runs', async () => {
    const { tool } = await setup({ macos_major: 14, subject: true })
    const other = await tempRoot(dirs)
    await writeFile(path.join(other, 'a.png'), 'X')
    const result = parse(await tool.run({ source: path.join(other, 'a.png') }, live()))
    expect(result.error?.code).toBe('E_DENIED')
  })

  it('an unusable helper is E_UNSUPPORTED', async () => {
    const root = await tempRoot(dirs)
    const source = path.join(root, 'a.png')
    await writeFile(source, 'X')
    const helper = createProcessHelperClient({ binary: path.join(root, 'missing'), timeoutMs: 2_000 })
    const result = parse(await createRemoveBackgroundTool({ helper, roots: [root] }).run({ source }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })

  it('the helper child gets a bare environment: no proxy, token or home leaks into it', async () => {
    const root = await tempRoot(dirs)
    const script = path.join(root, 'fake-helper.sh')
    await writeFile(
      script,
      '#!/bin/sh\nread line\nprintf \'{"id":"media","result":{"ok":true,"after":{"env":"%s"}}}\\n\' "$(env | sort | tr \'\\n\' \' \')"\n',
    )
    await chmod(script, 0o755)
    process.env.HTTPS_PROXY = 'http://proxy.invalid:3128'
    process.env.OPENAI_API_KEY = 'fake-key-for-test'
    try {
      const reply = await createProcessHelperClient({ binary: script, timeoutMs: 10_000 }).call('vision.background.remove', {}, { dryRun: true })
      const env = (reply.after as { env: string }).env
      expect(env).toContain('PATH=/usr/bin:/bin')
      expect(env).not.toMatch(/PROXY|OPENAI|HOME=/i)
    } finally {
      delete process.env.HTTPS_PROXY
      delete process.env.OPENAI_API_KEY
    }
  })

  it('no source on the background-removal path can reach the network', async () => {
    const dir = import.meta.dirname
    const swift = path.resolve(dir, '../../../native-os/helpers/macos-swift/Sources/Vision.swift')
    const onPath = ['bg-remove.ts', 'helper-client.ts', 'paths.ts', 'common.ts'].map((name) => path.join(dir, name))
    const net = /node:(?:http|https|net|tls|dgram|dns)|\bfetch\s*\(|WebSocket|XMLHttpRequest|undici|axios/
    for (const file of onPath) expect(await readFile(file, 'utf8'), file).not.toMatch(net)
    expect(await readFile(swift, 'utf8')).not.toMatch(/URLSession|NSURLConnection|CFNetwork|socket\(|connect\(|getaddrinfo|https?:\/\//)
    // the tool's only child process is the helper
    expect(await readFile(path.join(dir, 'bg-remove.ts'), 'utf8')).not.toMatch(/child_process|executor/)
  })
})

describe.skipIf(process.platform !== 'darwin')('Screen Recording probe through the real helper (permissions fixture)', () => {
  it('capture and record are refused when the helper reports denied, and run when granted', async () => {
    const root = await tempRoot(dirs)
    const denied = await fixtureHelper(root, { permissions: { ...GRANTED, screen_recording: 'denied' } })
    const executor = fakeExecutor(async (request) => {
      if (request.command === 'screencapture') await writeFile(request.args[request.args.length - 1]!, 'PNG')
      return ok()
    })
    const recorder = fakeRecorder()
    const dest = path.join(root, 'shot.png')

    const blocked = parse(await createCaptureTool({ os: 'darwin', helper: denied, executor, roots: [root] }).run({ mode: 'full', target: 'file', dest }, live()))
    expect(blocked.error?.code).toBe('E_DENIED')
    expect(blocked.error?.explanation).toContain('Screen Recording')
    const blockedRecord = parse(await createRecordTool({ os: 'darwin', helper: denied, recorder, roots: [root], settleMs: 5 }).run({ action: 'start', dest: path.join(root, 'c.mov'), duration_seconds: 5 }, live()))
    expect(blockedRecord.error?.code).toBe('E_DENIED')
    expect(executor.calls).toHaveLength(0)
    expect(recorder.started).toHaveLength(0)

    const granted = await fixtureHelper(root, { permissions: GRANTED })
    const shot = parse(await createCaptureTool({ os: 'darwin', helper: granted, executor, roots: [root] }).run({ mode: 'full', target: 'file', dest }, live('g')))
    expect(shot.ok).toBe(true)
    expect(await readFile(dest, 'utf8')).toBe('PNG')
  })
})
