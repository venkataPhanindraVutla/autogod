import { OmnisError } from '../../../../shared/src/index.js'
import { appliedResult, failedResult } from '../../convert/src/result.js'
import { defineMediaTool, withUntrusted } from './common.js'
import type { Logger, ToolContext, ToolResult } from './common.js'
import { createSpawnExecutor } from './executor.js'
import type { CommandExecutor } from './executor.js'
import { currentPlatform } from '../../../../shared/src/platform/index.js'
import type { PlatformOs } from '../../../../shared/src/platform/index.js'
import type { HelperClient } from './helper-client.js'
import { createHelperClientFromEnv } from './helper-client.js'
import { PlayerControlArgsSchema, PlayerStateArgsSchema } from './schema.js'
import type { Player, PlayerControlArgs } from './schema.js'

/**
 * Transport for Music and Spotify through `osascript -e` (rung T2: AppleScript). Every script is a
 * fixed constant that reads its values from `on run argv`; the only text spliced into a script is
 * the application name from a two-value enum. A track title, a position or a volume is never part
 * of the script text, so nothing a player reports can become code. The state is read back after
 * every action. A player that is not running is E_UNSUPPORTED: `tell application` would launch it,
 * so each script asks `is running` first, which does not.
 */
const APP: Record<Player, string> = { music: 'Music', spotify: 'Spotify' }
/** Music reports a track's length in seconds, Spotify in milliseconds. */
const DURATION: Record<Player, string> = { music: 'duration of current track', spotify: '(duration of current track) / 1000' }

function script(player: Player): string {
  const app = APP[player]
  return [
    'on run argv',
    '  set verb to item 1 of argv',
    '  set amount to item 2 of argv',
    `  if application "${app}" is not running then return "NOT_RUNNING"`,
    `  tell application "${app}"`,
    '    if verb is "play" then',
    '      play',
    '    else if verb is "pause" then',
    '      pause',
    '    else if verb is "next" then',
    '      next track',
    '    else if verb is "previous" then',
    '      previous track',
    '    else if verb is "seek" then',
    '      set player position to (amount as integer)',
    '    else if verb is "volume" then',
    '      set sound volume to (amount as integer)',
    '    end if',
    '    set st to player state as text',
    '    set pos to ""',
    '    set vol to ""',
    '    set nm to ""',
    '    set ar to ""',
    '    set du to ""',
    '    try',
    '      set pos to (round (player position) as integer) as text',
    '    end try',
    '    try',
    '      set vol to (sound volume as integer) as text',
    '    end try',
    '    try',
    '      set nm to name of current track',
    '      set ar to artist of current track',
    `      set du to (round (${DURATION[player]}) as integer) as text`,
    '    end try',
    '    return st & tab & pos & tab & vol & tab & nm & tab & ar & tab & du',
    '  end tell',
    'end run',
  ].join('\n')
}

export interface PlayerState {
  player: Player
  state: 'playing' | 'paused' | 'stopped' | 'unknown'
  position_seconds: number | null
  volume: number | null
  track: { name: string; artist: string; duration_seconds: number | null } | null
}

export interface PlayerDeps {
  executor?: CommandExecutor
  /** Test seam: which OS's backend to use. Default: the running one. */
  os?: PlatformOs
  logger?: Logger
  /** Pause between read-back attempts; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>
  readBackAttempts?: number
  /** Windows reads and drives SMTC through the native helper. Default: the helper named by OMNIS_NATIVE_HELPER. */
  helper?: HelperClient
}

/** The helper client is only built when Windows needs it, so macOS and Linux never read the helper env here. */
function lazyHelper(deps: PlayerDeps): () => HelperClient {
  let client: HelperClient | undefined = deps.helper
  return () => (client ??= createHelperClientFromEnv())
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Drive = (player: Player, verb: string, amount: string, ctx: ToolContext) => Promise<PlayerState>

/**
 * macOS drives Music and Spotify through AppleScript. Linux speaks MPRIS through `playerctl`:
 * `spotify` addresses that player by name, `music` means whichever MPRIS player is active (there is
 * no Apple Music). Windows reads SMTC sessions through the native helper (T-401).
 */
function driverFor(executor: CommandExecutor, os: PlatformOs, helper: () => HelperClient): Drive {
  if (os === 'darwin') return (player, verb, amount, ctx) => driveAppleScript(executor, player, verb, amount, ctx)
  if (os === 'linux') return (player, verb, amount, ctx) => driveMpris(executor, player, verb, amount, ctx)
  return (player, verb, amount, ctx) => driveSmtc(helper(), player, verb, amount, ctx)
}

/**
 * Windows drives whichever app owns a System Media Transport Controls session, through the native
 * helper's `smtc.*`. `spotify` picks the session whose app id names Spotify; `music` is the
 * current session. SMTC has no volume, so a volume change is E_UNSUPPORTED (the audio tools set it).
 */
async function driveSmtc(helper: HelperClient, player: Player, verb: string, amount: string, ctx: ToolContext): Promise<PlayerState> {
  const params: Record<string, unknown> = player === 'spotify' ? { app: 'spotify' } : {}
  if (verb === 'volume') {
    throw new OmnisError('E_UNSUPPORTED', 'Windows media sessions have no volume control: set the app volume with the audio tools')
  }
  if (verb !== 'state') {
    const control = await helper.call('smtc.control', { ...params, action: verb, ...(verb === 'seek' ? { position_seconds: amount } : {}) }, { dryRun: false, signal: ctx.signal })
    if (!control.ok) throw smtcFailure(player, control)
  }
  const reply = await helper.call('smtc.state', params, { dryRun: false, signal: ctx.signal })
  if (!reply.ok) throw smtcFailure(player, reply)
  const after = (reply.after ?? {}) as { state?: unknown; position_seconds?: unknown; title?: unknown; artist?: unknown; duration_seconds?: unknown }
  const state = after.state === 'playing' || after.state === 'paused' || after.state === 'stopped' ? after.state : null
  if (state === null) throw new OmnisError('E_UNSUPPORTED', 'the media session returned a state that was not understood')
  const seconds = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null)
  const title = typeof after.title === 'string' ? after.title : ''
  return {
    player,
    state,
    position_seconds: seconds(after.position_seconds),
    volume: null,
    track: title === '' ? null : { name: title, artist: typeof after.artist === 'string' ? after.artist : '', duration_seconds: seconds(after.duration_seconds) },
  }
}

function smtcFailure(player: Player, reply: { error?: { code: string; explanation: string } }): OmnisError {
  const code = reply.error?.code
  const known = code === 'E_DENIED' || code === 'E_TIMEOUT' || code === 'E_PARTIAL' ? code : 'E_UNSUPPORTED'
  return new OmnisError(known, reply.error?.explanation ?? `${player === 'spotify' ? 'Spotify' : 'no media player'} did not accept the command`)
}

const FIELD = '\u001f'
const MPRIS_FORMAT = ['status', 'position', 'volume', 'title', 'artist', 'mpris:length'].map((name) => `{{${name}}}`).join(FIELD)

function mprisFailure(player: Player, stderr: string): OmnisError {
  if (/no players? found|no player could handle/i.test(stderr)) {
    return new OmnisError('E_UNSUPPORTED', `${player === 'spotify' ? 'Spotify' : 'no MPRIS media player'} is not running and is not launched automatically`)
  }
  return new OmnisError('E_UNSUPPORTED', 'the media player did not accept the command')
}

async function driveMpris(executor: CommandExecutor, player: Player, verb: string, amount: string, ctx: ToolContext): Promise<PlayerState> {
  const target = player === 'spotify' ? ['-p', 'spotify'] : []
  if (verb !== 'state') {
    const command = verb === 'seek' ? ['position', amount] : verb === 'volume' ? ['volume', String(Number(amount) / 100)] : [verb]
    const sent = await executor.run({ command: 'playerctl', args: [...target, ...command], signal: ctx.signal, timeoutMs: 10_000 })
    if (sent.status !== 0) throw mprisFailure(player, sent.stderr)
  }
  const run = await executor.run({
    command: 'playerctl',
    args: [...target, 'metadata', '--format', MPRIS_FORMAT],
    signal: ctx.signal,
    timeoutMs: 10_000,
  })
  if (run.status !== 0) throw mprisFailure(player, run.stderr)
  const [status = '', position = '', volume = '', name = '', artist = '', length = ''] = run.stdout.replace(/\r?\n$/, '').split(FIELD)
  const lower = status.toLowerCase()
  const state = lower === 'playing' ? 'playing' : lower === 'paused' ? 'paused' : lower === 'stopped' ? 'stopped' : 'unknown'
  if (state === 'unknown') throw new OmnisError('E_UNSUPPORTED', 'the media player returned a state that was not understood')
  const micros = (text: string): number | null => (/^\d+$/.test(text) ? Math.round(Number(text) / 1_000_000) : null)
  const fraction = Number(volume)
  return {
    player,
    state,
    position_seconds: micros(position),
    volume: volume !== '' && Number.isFinite(fraction) ? Math.round(fraction * 100) : null,
    track: name === '' ? null : { name, artist, duration_seconds: micros(length) },
  }
}

async function driveAppleScript(
  executor: CommandExecutor,
  player: Player,
  verb: string,
  amount: string,
  ctx: ToolContext,
): Promise<PlayerState> {
  const run = await executor.run({
    command: 'osascript',
    args: ['-e', script(player), verb, amount],
    signal: ctx.signal,
    timeoutMs: 10_000,
  })
  if (run.status !== 0) throw osascriptFailure(player, run.stderr)
  return parseState(player, run.stdout.replace(/\r?\n$/, ''))
}

function osascriptFailure(player: Player, stderr: string): OmnisError {
  if (stderr.includes('-1743')) {
    return new OmnisError('E_DENIED', `Automation permission for ${APP[player]} is not granted: allow it in System Settings > Privacy & Security > Automation`)
  }
  if (/-1728|-10814|-600|Can.t get application/i.test(stderr)) {
    return new OmnisError('E_UNSUPPORTED', `${APP[player]} is not installed`)
  }
  return new OmnisError('E_UNSUPPORTED', `${APP[player]} did not accept the command`)
}

function parseState(player: Player, output: string): PlayerState {
  if (output === 'NOT_RUNNING') {
    throw new OmnisError('E_UNSUPPORTED', `${APP[player]} is not running and is not launched automatically`)
  }
  const [raw = '', position = '', volume = '', name = '', artist = '', duration = ''] = output.split('\t')
  const lower = raw.toLowerCase()
  const state = lower.includes('paus') ? 'paused' : lower.includes('play') ? 'playing' : lower.includes('stop') ? 'stopped' : 'unknown'
  if (state === 'unknown') throw new OmnisError('E_UNSUPPORTED', `${APP[player]} returned a state that was not understood`)
  const whole = (text: string): number | null => (/^-?\d+$/.test(text) ? Number(text) : null)
  return {
    player,
    state,
    position_seconds: whole(position),
    volume: whole(volume),
    track: name === '' ? null : { name, artist, duration_seconds: whole(duration) },
  }
}

export function createPlayerStateTool(deps: PlayerDeps = {}) {
  const executor = deps.executor ?? createSpawnExecutor()
  const drive = driverFor(executor, deps.os ?? currentPlatform().os, lazyHelper(deps))
  return defineMediaTool({
    id: 'media.player.state',
    description: 'Read the transport state of Music or Spotify (macOS), an MPRIS player through playerctl (Linux) or a System Media Transport Controls session (Windows): playing, position, volume and current track. A player that is not running is E_UNSUPPORTED.',
    tier: 0,
    rungs: ['T2'],
    mutating: false,
    escalation: [],
    schema: PlayerStateArgsSchema,
    logger: deps.logger,
    async run(args, ctx) {
      const state = await drive(args.player, 'state', '0', ctx)
      return withUntrusted(
        appliedResult({ dryRun: ctx.dryRun, before: state, after: state, undo: null, reason: 'a read changes nothing' }),
      )
    },
  })
}

export function createPlayerControlTool(deps: PlayerDeps = {}) {
  const executor = deps.executor ?? createSpawnExecutor()
  const sleep = deps.sleep ?? wait
  const drive = driverFor(executor, deps.os ?? currentPlatform().os, lazyHelper(deps))
  const attempts = deps.readBackAttempts ?? 4
  return defineMediaTool({
    id: 'media.player.control',
    description: 'Play, pause, next, previous, seek or set the volume of Music or Spotify, then read the state back. Browser media is out of scope.',
    tier: 1,
    rungs: ['T2'],
    mutating: true,
    escalation: [],
    schema: PlayerControlArgsSchema,
    logger: deps.logger,
    async run(args, ctx): Promise<ToolResult> {
      const before = await drive(args.player, 'state', '0', ctx)
      if (ctx.dryRun) {
        return withUntrusted(
          appliedResult({
            dryRun: true,
            before,
            after: { planned: describe(args) },
            undo: null,
            reason: 'a dry run applies nothing',
          }),
        )
      }
      const verb = args.action
      const amount = args.action === 'seek' ? String(Math.round(args.position_seconds)) : args.action === 'volume' ? String(args.volume) : '0'
      let after = await drive(args.player, verb, amount, ctx)
      for (let attempt = 1; !confirmed(args, before, after) && attempt < attempts; attempt += 1) {
        await sleep(250)
        after = await drive(args.player, 'state', '0', ctx)
      }
      if (!confirmed(args, before, after)) {
        return withUntrusted(
          failedResult({
            dryRun: false,
            code: 'E_PARTIAL',
            explanation: `${APP[args.player]} did not confirm ${verb}: the state read back does not show the change`,
            before,
            after,
            reason: 'the player did not confirm a change, so none is recorded',
          }),
        )
      }
      // Transport has no journal: the inverse is another control call, and `before` carries the old state.
      return withUntrusted(
        appliedResult({
          dryRun: false,
          before,
          after,
          undo: null,
          reason: 'transport is undone by a new control call; the previous state is in before',
        }),
      )
    },
  })
}

function describe(args: PlayerControlArgs): string {
  if (args.action === 'seek') return `seek to ${Math.round(args.position_seconds)}s`
  if (args.action === 'volume') return `set volume to ${args.volume}`
  return args.action
}

/** The change is proven by the state read back, not by the command having exited 0. */
function confirmed(args: PlayerControlArgs, before: PlayerState, after: PlayerState): boolean {
  switch (args.action) {
    case 'play':
      return after.state === 'playing'
    case 'pause':
      return after.state === 'paused' || after.state === 'stopped'
    case 'volume':
      return after.volume === args.volume
    case 'seek':
      return after.position_seconds !== null && Math.abs(after.position_seconds - Math.round(args.position_seconds)) <= 2
    case 'next':
      return trackKey(after) !== trackKey(before)
    case 'previous':
      return trackKey(after) !== trackKey(before) || (after.position_seconds ?? 0) < (before.position_seconds ?? 0)
  }
}

function trackKey(state: PlayerState): string {
  return state.track ? `${state.track.name}\0${state.track.artist}` : ''
}
