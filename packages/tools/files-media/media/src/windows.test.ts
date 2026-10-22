import { readdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createCaptureTool } from './capture.js'
import { captureParams } from './capture-windows.js'
import type { HelperClient, HelperReply } from './helper-client.js'
import { undoMedia } from './index.js'
import { createPlayerControlTool, createPlayerStateTool } from './player.js'
import { createRecordTool } from './record.js'
import { cleanup, dry, fakeExecutor, fakeRecorder, live, tempRoot } from './testing/fakes.js'

const dirs: string[] = []
afterEach(() => cleanup(dirs))
const parse = ToolResultSchema.parse.bind(ToolResultSchema)
const noSleep = async (): Promise<void> => undefined

type Handler = (method: string, params: Record<string, unknown>) => HelperReply | Promise<HelperReply>

function scriptedHelper(handler: Handler): HelperClient & { calls: Array<{ method: string; params: Record<string, unknown> }> } {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  return {
    calls,
    async call(method, params) {
      calls.push({ method, params })
      return handler(method, params)
    },
  }
}

const failure = (code: string, explanation: string): HelperReply => ({ ok: false, after: null, error: { code, explanation } })

describe('media.screen.capture on Windows (native helper)', () => {
  it('builds string params with the enums, integers and one path, and no permission probe', async () => {
    expect(captureParams({ mode: 'region', target: 'file', dest: 'C:\\a.png', region: { x: 1, y: 2, width: 30, height: 40 } }, 'C:\\a.png')).toEqual({
      mode: 'region',
      target: 'file',
      x: '1',
      y: '2',
      width: '30',
      height: '40',
      dest: 'C:\\a.png',
    })
    expect(captureParams({ mode: 'window', target: 'clipboard', window_id: 66 }, null)).toEqual({ mode: 'window', target: 'clipboard', window_id: '66' })
  })

  it('writes the png the helper made, reads its size back, and undo removes it', async () => {
    const root = await tempRoot(dirs)
    const helper = scriptedHelper(async (method, params) => {
      if (method !== 'screen.capture') return failure('E_UNSUPPORTED', 'unexpected')
      await writeFile(params.dest as string, Buffer.from('PNGBYTES'))
      return { ok: true, after: { width: 10, height: 10 } }
    })
    const tool = createCaptureTool({ helper, os: 'win32', executor: fakeExecutor(() => ({ status: 1, stdout: '', stderr: '' })), roots: [root] })
    const dest = path.join(root, 'shot.png')
    const result = parse(await tool.run({ mode: 'full', target: 'file', dest }, live()))
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ target: 'file', dest, bytes: 8 })
    expect(helper.calls.map((call) => call.method)).toEqual(['screen.capture'])
    await undoMedia(result.undo_handle as string)
    await expect(stat(dest)).rejects.toThrow()
  })

  it('a dry run touches nothing and does not call the helper', async () => {
    const root = await tempRoot(dirs)
    const helper = scriptedHelper(() => failure('E_UNSUPPORTED', 'must not be called'))
    const tool = createCaptureTool({ helper, os: 'win32', roots: [root] })
    const result = parse(await tool.run({ mode: 'full', target: 'file', dest: path.join(root, 'shot.png') }, dry()))
    expect(result.ok).toBe(true)
    expect(helper.calls).toEqual([])
    expect((await readdir(root)).filter((name) => !name.startsWith('.'))).toEqual([])
  })

  it('a helper refusal is reported with its code and leaves no file', async () => {
    const root = await tempRoot(dirs)
    const helper = scriptedHelper(() => failure('E_DENIED', 'the window cannot be captured'))
    const tool = createCaptureTool({ helper, os: 'win32', roots: [root] })
    const result = parse(await tool.run({ mode: 'window', window_id: 5, target: 'file', dest: path.join(root, 'w.png') }, live()))
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'the window cannot be captured' })
    expect((await readdir(root)).filter((name) => !name.startsWith('.'))).toEqual([])
  })

  it('a helper that reports success without writing is E_UNSUPPORTED', async () => {
    const root = await tempRoot(dirs)
    const tool = createCaptureTool({ helper: scriptedHelper(() => ({ ok: true, after: {} })), os: 'win32', roots: [root] })
    const result = parse(await tool.run({ mode: 'full', target: 'file', dest: path.join(root, 'x.png') }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })

  it('only png is written on Windows', async () => {
    const root = await tempRoot(dirs)
    const helper = scriptedHelper(() => ({ ok: true, after: {} }))
    const tool = createCaptureTool({ helper, os: 'win32', roots: [root] })
    const result = parse(await tool.run({ mode: 'full', target: 'file', dest: path.join(root, 'x.jpg') }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('.png')
    expect(helper.calls).toEqual([])
  })

  it('a clipboard capture is confirmed by the helper, and an unconfirmed one fails', async () => {
    const root = await tempRoot(dirs)
    const good = createCaptureTool({ helper: scriptedHelper(() => ({ ok: true, after: { clipboard_has_image: true } })), os: 'win32', roots: [root] })
    expect(parse(await good.run({ mode: 'full', target: 'clipboard' }, live())).after).toMatchObject({ target: 'clipboard', clipboard_has_image: true })
    const bad = createCaptureTool({ helper: scriptedHelper(() => ({ ok: true, after: { clipboard_has_image: false } })), os: 'win32', roots: [root] })
    expect(parse(await bad.run({ mode: 'full', target: 'clipboard' }, live('k2'))).error?.code).toBe('E_UNSUPPORTED')
  })

  it('recording stays E_UNSUPPORTED on Windows with a reason', async () => {
    const root = await tempRoot(dirs)
    const tool = createRecordTool({ helper: scriptedHelper(() => failure('E_UNSUPPORTED', 'x')), os: 'win32', roots: [root], recorder: fakeRecorder() })
    const result = parse(await tool.run({ action: 'start', dest: path.join(root, 'r.mov') }, live('k3')))
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })
})

interface Session {
  running: boolean
  state: 'playing' | 'paused' | 'stopped'
  position: number
  index: number
  obeys: boolean
}

const TRACKS = [
  { title: 'Alpha', artist: 'One', duration: 200 },
  { title: 'Beta', artist: 'Two', duration: 180 },
]

/** The helper's `smtc.*`: a session table behind the same two methods. */
function smtc(session: Session): HelperClient & { calls: Array<{ method: string; params: Record<string, unknown> }> } {
  return scriptedHelper((method, params) => {
    if (!session.running) return failure('E_UNSUPPORTED', 'no media session is running')
    if (method === 'smtc.control' && session.obeys) {
      const action = params.action
      if (action === 'play') session.state = 'playing'
      if (action === 'pause') session.state = 'paused'
      if (action === 'next') [session.index, session.position] = [(session.index + 1) % TRACKS.length, 0]
      if (action === 'previous') [session.index, session.position] = [(session.index + TRACKS.length - 1) % TRACKS.length, 0]
      if (action === 'seek') session.position = Number(params.position_seconds)
      return { ok: true, after: { accepted: true } }
    }
    if (method === 'smtc.control') return { ok: true, after: { accepted: true } }
    const track = TRACKS[session.index]
    return { ok: true, after: { state: session.state, position_seconds: session.position, title: track?.title, artist: track?.artist, duration_seconds: track?.duration, app: 'Spotify.exe' } }
  })
}

describe('media.player.* on Windows (SMTC through the native helper)', () => {
  const fresh = (): Session => ({ running: true, state: 'paused', position: 10, index: 0, obeys: true })

  it('reads the state, tags the track as untrusted tool output, and has no volume', async () => {
    const helper = smtc(fresh())
    const tool = createPlayerStateTool({ os: 'win32', helper })
    const result = parse(await tool.run({ player: 'spotify' }, live()))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ player: 'spotify', state: 'paused', position_seconds: 10, volume: null, track: { name: 'Alpha', artist: 'One', duration_seconds: 200 } })
    expect(result.untrusted).toEqual({ source: 'tool_output' })
    expect(helper.calls[0]).toEqual({ method: 'smtc.state', params: { app: 'spotify' } })
  })

  it('"music" addresses the current session (no app filter)', async () => {
    const helper = smtc(fresh())
    await createPlayerStateTool({ os: 'win32', helper }).run({ player: 'music' }, live())
    expect(helper.calls[0]?.params).toEqual({})
  })

  it('play, seek and next are sent as helper actions and read back', async () => {
    const session = fresh()
    const helper = smtc(session)
    const tool = createPlayerControlTool({ os: 'win32', helper, sleep: noSleep })
    expect(parse(await tool.run({ player: 'spotify', action: 'play' }, live('a'))).after).toMatchObject({ state: 'playing' })
    expect(parse(await tool.run({ player: 'spotify', action: 'seek', position_seconds: 90 }, live('b'))).after).toMatchObject({ position_seconds: 90 })
    expect(parse(await tool.run({ player: 'spotify', action: 'next' }, live('c'))).after).toMatchObject({ track: { name: 'Beta' } })
    const controls = helper.calls.filter((call) => call.method === 'smtc.control').map((call) => call.params)
    expect(controls).toEqual([
      { app: 'spotify', action: 'play' },
      { app: 'spotify', action: 'seek', position_seconds: '90' },
      { app: 'spotify', action: 'next' },
    ])
  })

  it('a session that ignores the command is E_PARTIAL', async () => {
    const session = { ...fresh(), obeys: false }
    const tool = createPlayerControlTool({ os: 'win32', helper: smtc(session), sleep: noSleep })
    const result = parse(await tool.run({ player: 'spotify', action: 'play' }, live()))
    expect(result.error?.code).toBe('E_PARTIAL')
  })

  it('a volume change is E_UNSUPPORTED and sends nothing', async () => {
    const helper = smtc(fresh())
    const tool = createPlayerControlTool({ os: 'win32', helper, sleep: noSleep })
    const result = parse(await tool.run({ player: 'spotify', action: 'volume', volume: 30 }, live()))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('volume')
    expect(helper.calls.filter((call) => call.method === 'smtc.control')).toEqual([])
  })

  it('no session is E_UNSUPPORTED with the helper reason, and a dry run only reads', async () => {
    const stopped = createPlayerStateTool({ os: 'win32', helper: smtc({ ...fresh(), running: false }) })
    expect(parse(await stopped.run({ player: 'spotify' }, live())).error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'no media session is running' })
    const helper = smtc(fresh())
    const planned = parse(await createPlayerControlTool({ os: 'win32', helper }).run({ player: 'spotify', action: 'pause' }, dry()))
    expect(planned.ok).toBe(true)
    expect(helper.calls.map((call) => call.method)).toEqual(['smtc.state'])
  })
})
