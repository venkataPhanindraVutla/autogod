import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createCaptureTool } from './capture.js'
import { createImageEditTool } from './image-edit.js'
import { createPlayerControlTool, createPlayerStateTool } from './player.js'
import { createRecordTool } from './record.js'
import { cleanup, dry, fakeExecutor, fakeHelper, fakeRecorder, live, ok, tempRoot } from './testing/fakes.js'
import { undoMedia } from './index.js'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const parse = ToolResultSchema.parse.bind(ToolResultSchema)
const noSleep = async (): Promise<void> => undefined

/** A 40x20 image: left half red, right half blue, so a flip or a rotate is visible in the pixels. */
async function makeImage(file: string): Promise<void> {
  const left = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 255, g: 0, b: 0 } } }).png().toBuffer()
  await sharp({ create: { width: 40, height: 20, channels: 3, background: { r: 0, g: 0, b: 255 } } })
    .composite([{ input: left, left: 0, top: 0 }])
    .png()
    .toFile(file)
}

async function pixel(file: string, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true })
  const at = (y * info.width + x) * info.channels
  return [data[at] ?? -1, data[at + 1] ?? -1, data[at + 2] ?? -1]
}

describe('media.image.edit with the real sharp engine', () => {
  async function setup() {
    const root = await tempRoot(dirs)
    const source = path.join(root, 'photo.png')
    await makeImage(source)
    return { root, source, tool: createImageEditTool({ roots: [root] }) }
  }

  it('crops, rotates and reads the size back from the written file', async () => {
    const { root, source, tool } = await setup()
    const result = parse(await tool.run({ source, operations: [{ op: 'crop', width: 20, height: 10 }, { op: 'rotate', degrees: 90 }] }, live()))
    expect(result.ok).toBe(true)
    const dest = path.join(root, 'photo-edited.png')
    expect(result.after).toMatchObject({ dest, width: 10, height: 20 })
    expect(await sharp(dest).metadata()).toMatchObject({ width: 10, height: 20 })
    expect((await sharp(source).metadata()).width).toBe(40)
  })

  it('flips horizontally in the pixels and undo removes the new file', async () => {
    const { root, source, tool } = await setup()
    expect(await pixel(source, 0, 0)).toEqual([255, 0, 0])
    const result = parse(await tool.run({ source, operations: [{ op: 'flip', direction: 'horizontal' }] }, live()))
    const dest = path.join(root, 'photo-edited.png')
    expect(await pixel(dest, 39, 0)).toEqual([255, 0, 0])
    expect(await pixel(dest, 0, 0)).toEqual([0, 0, 255])
    expect((await undoMedia(result.undo_handle as string)).ok).toBe(true)
    await expect(stat(dest)).rejects.toThrow()
  })

  it('resizes with contain to the exact planned size and converts the format by extension', async () => {
    const { root, source, tool } = await setup()
    const dest = path.join(root, 'small.jpg')
    const result = parse(await tool.run({ source, dest, operations: [{ op: 'resize', width: 20, height: 20, fit: 'contain' }] }, live()))
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ width: 20, height: 10 })
    expect(await sharp(dest).metadata()).toMatchObject({ format: 'jpeg', width: 20, height: 10 })
  })

  it('grayscale leaves equal colour channels', async () => {
    const { root, source, tool } = await setup()
    const result = parse(await tool.run({ source, operations: [{ op: 'filter', filter: 'grayscale' }] }, live()))
    expect(result.ok).toBe(true)
    const [r, g, b] = await pixel(path.join(root, 'photo-edited.png'), 0, 0)
    expect(r).toBe(g)
    expect(g).toBe(b)
  })

  it('overwrite keeps the original bytes for undo', async () => {
    const { source, tool } = await setup()
    const original = await readFile(source)
    const result = parse(await tool.run({ source, dest: source, overwrite: true, operations: [{ op: 'rotate', degrees: 90 }] }, live()))
    expect(result.ok).toBe(true)
    expect(await sharp(source).metadata()).toMatchObject({ width: 20, height: 40 })
    expect((await undoMedia(result.undo_handle as string)).ok).toBe(true)
    expect((await readFile(source)).equals(original)).toBe(true)
  })

  it('a dry run states the size and writes nothing; a crop outside the image is E_UNSUPPORTED', async () => {
    const { root, source, tool } = await setup()
    const planned = parse(await tool.run({ source, operations: [{ op: 'resize', width: 10 }] }, dry()))
    expect(planned.after).toMatchObject({ width: 10, height: 5 })
    await expect(stat(path.join(root, 'photo-edited.png'))).rejects.toThrow()
    const bad = parse(await tool.run({ source, operations: [{ op: 'crop', width: 50, height: 5 }] }, live()))
    expect(bad.error?.code).toBe('E_UNSUPPORTED')
  })

  it('a file that is not an image, and bmp, are E_UNSUPPORTED with a reason', async () => {
    const { root, tool } = await setup()
    const broken = path.join(root, 'broken.png')
    await writeFile(broken, 'not an image')
    const result = parse(await tool.run({ source: broken, operations: [{ op: 'flip', direction: 'vertical' }] }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    const bmp = path.join(root, 'old.bmp')
    await writeFile(bmp, 'BM')
    const refused = parse(await tool.run({ source: bmp, operations: [{ op: 'flip', direction: 'vertical' }] }, live()))
    expect(refused.error).toMatchObject({ code: 'E_UNSUPPORTED', explanation: expect.stringContaining('bmp') })
  })
})

describe('media.player on Linux (MPRIS through playerctl)', () => {
  const FIELD = '\u001f'

  function fakePlayerctl() {
    const player = { status: 'Paused', position: 10_000_000, volume: 0.4, title: 'Alpha', artist: 'One', length: 200_000_000, running: true }
    const executor = fakeExecutor((request) => {
      if (request.command !== 'playerctl') return { status: 1, stdout: '', stderr: 'unexpected command' }
      if (!player.running) return { status: 1, stdout: '', stderr: 'No players found' }
      const args = request.args.filter((arg, index, all) => arg !== '-p' && all[index - 1] !== '-p')
      const [verb = '', value = ''] = args
      if (verb === 'play') player.status = 'Playing'
      if (verb === 'pause') player.status = 'Paused'
      if (verb === 'next') [player.title, player.artist, player.position] = ['Beta', 'Two', 0]
      if (verb === 'position') player.position = Number(value) * 1_000_000
      if (verb === 'volume') player.volume = Number(value)
      if (verb === 'metadata') {
        return ok([player.status, player.position, player.volume, player.title, player.artist, player.length].join(FIELD) + '\n')
      }
      return ok()
    })
    return { player, executor }
  }

  it('reads state and tags the result, addressing spotify by name', async () => {
    const { executor } = fakePlayerctl()
    const result = parse(await createPlayerStateTool({ os: 'linux', executor }).run({ player: 'spotify' }, live()))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({
      player: 'spotify',
      state: 'paused',
      position_seconds: 10,
      volume: 40,
      track: { name: 'Alpha', artist: 'One', duration_seconds: 200 },
    })
    expect(executor.calls[0]?.args.slice(0, 2)).toEqual(['-p', 'spotify'])
    const any = fakePlayerctl()
    await createPlayerStateTool({ os: 'linux', executor: any.executor }).run({ player: 'music' }, live())
    expect(any.executor.calls[0]?.args[0]).toBe('metadata')
  })

  it('play, seek, volume and next are confirmed by the state read back', async () => {
    const { executor } = fakePlayerctl()
    const control = createPlayerControlTool({ os: 'linux', executor, sleep: noSleep })
    expect(parse(await control.run({ player: 'music', action: 'play' }, live('a'))).after).toMatchObject({ state: 'playing' })
    expect(parse(await control.run({ player: 'music', action: 'seek', position_seconds: 90 }, live('b'))).after).toMatchObject({ position_seconds: 90 })
    expect(parse(await control.run({ player: 'music', action: 'volume', volume: 70 }, live('c'))).after).toMatchObject({ volume: 70 })
    expect(parse(await control.run({ player: 'music', action: 'next' }, live('d'))).after).toMatchObject({ track: { name: 'Beta' } })
    const volumeCall = executor.calls.find((call) => call.args[0] === 'volume')
    expect(volumeCall?.args).toEqual(['volume', '0.7'])
  })

  it('no player running is E_UNSUPPORTED, and a missing playerctl says so', async () => {
    const stopped = fakePlayerctl()
    stopped.player.running = false
    const result = parse(await createPlayerStateTool({ os: 'linux', executor: stopped.executor }).run({ player: 'spotify' }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('not running')
    const missing = {
      async run(): Promise<never> {
        const { OmnisError } = await import('../../../../shared/src/index.js')
        throw new OmnisError('E_UNSUPPORTED', 'playerctl is not installed')
      },
    }
    const none = parse(await createPlayerStateTool({ os: 'linux', executor: missing }).run({ player: 'music' }, live()))
    expect(none.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'playerctl is not installed' })
  })
})

describe('screen capture and recording on Linux are E_UNSUPPORTED with a reason', () => {
  it('capture names the missing portal method, before any helper probe or command', async () => {
    const root = await tempRoot(dirs)
    const helper = fakeHelper('granted')
    const executor = fakeExecutor(() => ok())
    const result = parse(
      await createCaptureTool({ os: 'linux', helper, executor, roots: [root] }).run({ mode: 'full', target: 'file', dest: path.join(root, 's.png') }, live()),
    )
    expect(result.error).toMatchObject({ code: 'E_UNSUPPORTED', explanation: expect.stringContaining('xdg-desktop-portal') })
    expect(helper.calls).toEqual([])
    expect(executor.calls).toEqual([])
  })

  it('recording is E_UNSUPPORTED and starts nothing', async () => {
    const root = await tempRoot(dirs)
    const recorder = fakeRecorder()
    const result = parse(
      await createRecordTool({ os: 'linux', helper: fakeHelper('granted'), recorder, roots: [root] }).run(
        { action: 'start', dest: path.join(root, 'r.mov'), duration_seconds: 5 },
        live(),
      ),
    )
    expect(result.error).toMatchObject({ code: 'E_UNSUPPORTED', explanation: expect.stringContaining('Linux') })
    expect(recorder.started).toEqual([])
  })
})
