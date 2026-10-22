import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { OmnisError } from '../../../../../shared/src/index.js'
import type { ToolContext } from '../../../../../shared/src/index.js'
import type { CommandExecutor, ExecRequest, ExecResult } from '../executor.js'
import type { ApplyRequest, ImageEngine } from '../sharp-engine.js'
import type { HelperClient, HelperReply } from '../helper-client.js'
import type { RecorderAdapter, RecordingHandle } from '../record.js'

export const live = (key = 'k1'): ToolContext => ({ dryRun: false, idempotencyKey: key, signal: undefined })
export const dry = (): ToolContext => ({ dryRun: true, idempotencyKey: undefined, signal: undefined })

export async function tempRoot(dirs: string[]): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t300-')))
  dirs.push(dir)
  return dir
}

export async function cleanup(dirs: string[]): Promise<void> {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
}

export const ok = (stdout = ''): ExecResult => ({ status: 0, stdout, stderr: '' })

/** An executor whose behaviour is one function; every request is recorded. */
export function fakeExecutor(handler: (request: ExecRequest) => ExecResult | Promise<ExecResult>): CommandExecutor & { calls: ExecRequest[] } {
  const calls: ExecRequest[] = []
  return {
    calls,
    async run(request) {
      calls.push(request)
      return handler(request)
    },
  }
}

/** A helper that answers permissions.probe from a table and records every call. */
export function fakeHelper(screen: 'granted' | 'denied' | 'unavailable'): HelperClient & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async call(method): Promise<HelperReply> {
      calls.push(method)
      if (screen === 'unavailable') throw new OmnisError('E_UNSUPPORTED', 'the macOS helper could not be started')
      return {
        ok: true,
        after: { accessibility: 'granted', screen_recording: screen, microphone: 'granted', automation: 'granted' },
      }
    },
  }
}

export interface FakePlayerState {
  running: boolean
  state: 'playing' | 'paused' | 'stopped'
  position: number
  volume: number
  tracks: { name: string; artist: string; duration: number }[]
  index: number
  /** When false the fake ignores every command, like a player that did not obey. */
  obeys: boolean
  stderr?: string
}

export const TRACKS = [
  { name: 'Alpha', artist: 'One', duration: 200 },
  { name: 'Beta', artist: 'Two', duration: 180 },
]

export function freshPlayer(): FakePlayerState {
  return { running: true, state: 'paused', position: 10, volume: 40, tracks: TRACKS.map((t) => ({ ...t })), index: 0, obeys: true }
}

/** Behaves like the AppleScript: verb is argv item 1, amount item 2, reply is tab separated. */
export function fakeOsascript(player: FakePlayerState): CommandExecutor & { calls: ExecRequest[] } {
  return fakeExecutor((request) => {
    if (request.command !== 'osascript') return { status: 1, stdout: '', stderr: 'unexpected command' }
    if (player.stderr) return { status: 1, stdout: '', stderr: player.stderr }
    if (!player.running) return ok('NOT_RUNNING\n')
    const verb = request.args[2]
    const amount = request.args[3] ?? '0'
    if (player.obeys) {
      if (verb === 'play') player.state = 'playing'
      if (verb === 'pause') player.state = 'paused'
      if (verb === 'next') [player.index, player.position] = [(player.index + 1) % player.tracks.length, 0]
      if (verb === 'previous') [player.index, player.position] = [(player.index + player.tracks.length - 1) % player.tracks.length, 0]
      if (verb === 'seek') player.position = Number(amount)
      if (verb === 'volume') player.volume = Number(amount)
    }
    const track = player.tracks[player.index]
    return ok([player.state, player.position, player.volume, track?.name ?? '', track?.artist ?? '', track?.duration ?? ''].join('\t') + '\n')
  })
}

/** An image engine over a size table: `read` looks a file up, `apply` replays the ops on the size and writes the output. */
export function fakeImageEngine(
  sizes: Map<string, { width: number; height: number }>,
  options: { skewOutput?: boolean } = {},
): ImageEngine & { applied: ApplyRequest[]; reads: string[] } {
  const applied: ApplyRequest[] = []
  const reads: string[] = []
  return {
    applied,
    reads,
    async read(file) {
      reads.push(file)
      const size = sizes.get(file)
      if (!size) throw new OmnisError('E_UNSUPPORTED', 'the image could not be read: the file is not an image the engine understands')
      return { ...size }
    },
    async apply(request) {
      applied.push(request)
      let size = { ...(sizes.get(request.source) ?? { width: 1, height: 1 }) }
      for (const step of request.ops) {
        if (step.op === 'crop' || step.op === 'resize') size = { width: step.width, height: step.height }
        if (step.op === 'rotate' && step.degrees !== 180) size = { width: size.height, height: size.width }
      }
      await writeFile(request.dest, `EDITED:${JSON.stringify(request.ops)}`)
      sizes.set(request.dest, options.skewOutput ? { width: size.width + 1, height: size.height } : size)
    },
  }
}

export function fakeRecorder(options: { diesAtOnce?: boolean; writeOnStop?: string } = {}): RecorderAdapter & { started: string[][]; stops: number } {
  const state = { started: [] as string[][], stops: 0 }
  return Object.assign(state, {
    start(argv: readonly string[]): RecordingHandle {
      state.started.push([...argv])
      let finish: (status: number | null) => void = () => undefined
      const exited = new Promise<number | null>((resolve) => {
        finish = resolve
      })
      if (options.diesAtOnce) finish(1)
      return {
        exited,
        stop() {
          state.stops += 1
          const dest = argv[argv.length - 1] as string
          void writeFile(dest, options.writeOnStop ?? 'MOVIE-BYTES').then(() => finish(0))
        },
      }
    },
  })
}
