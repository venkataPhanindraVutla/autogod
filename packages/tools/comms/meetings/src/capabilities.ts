import { createHash } from 'node:crypto'
import { CapabilitySchema, ToolResultSchema, type ErrorCode } from '@omnis/capability-spec'
import { createId, createLogger, defineTool, type Logger, type ToolContext, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import { z } from 'zod'
import { currentPlatform, type PlatformOs } from '@omnis/shared/platform'
import { appsFor, CREDENTIAL_TITLE, type AppProfile, type ToggleLabels } from './apps.js'
import { parseMeetingLink, type Provider } from './links.js'
import type {
  AxNode,
  AxPort,
  BrowserTabPort,
  HotkeyPort,
  IdempotencyStore,
  InputLockLeasePort,
  InputLockPort,
  OpenerPort,
} from './ports.js'
import { PortUnavailableError } from './ports.js'

export interface MeetingsDeps {
  ax: AxPort
  hotkeys: HotkeyPort
  opener: OpenerPort
  inputLock: InputLockPort
  browser: BrowserTabPort
  store: IdempotencyStore
  logger?: Logger
  /** Selects the app and hotkey tables. Default: this machine's OS. */
  os?: PlatformOs
  /** Read-back polling. Tests pass `settleMs: 0`. */
  settleMs?: number
  attempts?: number
  sleep?: (ms: number) => Promise<void>
}

export interface Meetings {
  tools: ToolDefinition[]
  /** Reverses a mic or camera change made earlier in this session. */
  undo(handle: string, signal?: AbortSignal): Promise<ToolResultBody>
}

const ProviderSchema = z.enum(['zoom', 'teams', 'meet'])
const JoinArgs = z.object({
  /** An https meeting link. The only free text; parsed, never passed to a shell. */
  url: z.string().min(1).max(2048),
  display_name: z.string().min(1).max(80).optional(),
})
const ToggleArgs = z.object({ provider: ProviderSchema, device: z.enum(['mic', 'camera']), state: z.enum(['on', 'off']) })
const ShareArgs = z
  .object({
    provider: ProviderSchema,
    target: z.enum(['screen', 'window']),
    app: z.string().regex(/^[A-Za-z0-9 ._-]{1,100}$/).optional(),
    window_title: z.string().min(1).max(200).optional(),
  })
  .refine((a) => a.target === 'screen' || a.app !== undefined, 'a window share names its app')
const ProviderArgs = z.object({ provider: ProviderSchema })

const READ_ONLY = 'read-only capability; nothing changes'

function result(r: z.input<typeof ToolResultSchema>): ToolResultBody {
  return ToolResultSchema.parse(r)
}
function failure(dryRun: boolean, code: ErrorCode, explanation: string, after: unknown = null): ToolResultBody {
  return result({
    ok: false,
    dry_run: dryRun,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'nothing was changed or the change cannot be undone from here',
    error: { code, explanation },
  })
}
const fingerprint = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const norm = (t: string) => t.trim().toLowerCase()

/** Title equals a label, or starts with it followed by a comma ("Mute, audio"). */
function titled(node: AxNode, labels: readonly string[]): boolean {
  const t = norm(node.title)
  return labels.some((l) => t === l || t.startsWith(`${l},`))
}
const anyTitled = (nodes: AxNode[], labels: readonly string[]) => nodes.filter((n) => titled(n, labels))

/** `true` on, `false` off, `null` when neither or both labels are present. */
function readToggle(nodes: AxNode[], labels: ToggleLabels): boolean | null {
  const on = anyTitled(nodes, labels.whenOn).length > 0
  const off = anyTitled(nodes, labels.whenOff).length > 0
  if (on === off) return null
  return on
}

interface CallState {
  in_call: boolean
  mic: boolean | null
  camera: boolean | null
  sharing: boolean
}

class Stop extends Error {
  constructor(
    readonly code: ErrorCode,
    explanation: string,
  ) {
    super(explanation)
  }
}

export function createMeetings(deps: MeetingsDeps): Meetings {
  const logger = deps.logger ?? createLogger()
  const APPS = appsFor(deps.os ?? currentPlatform().os)
  const settleMs = deps.settleMs ?? 250
  const attempts = deps.attempts ?? 4
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const journal = new Map<
    string,
    { kind: 'toggle'; provider: Provider; device: 'mic' | 'camera'; state: 'on' | 'off' } | { kind: 'stop_share'; provider: Provider }
  >()
  const memo = new Map<string, { fingerprint: string; result: ToolResultBody }>()

  async function nodesOf(profile: AppProfile): Promise<AxNode[] | null> {
    const nodes = await deps.ax.snapshot(profile.app)
    return nodes === null || nodes.length === 0 ? null : nodes
  }

  function toState(profile: AppProfile, nodes: AxNode[]): CallState {
    const inCall = anyTitled(nodes, profile.leaveButtons).length > 0
    return {
      in_call: inCall,
      mic: inCall ? readToggle(nodes, profile.mic) : null,
      camera: inCall ? readToggle(nodes, profile.camera) : null,
      sharing: inCall && anyTitled(nodes, profile.sharingIndicator).length > 0,
    }
  }
  async function readState(profile: AppProfile): Promise<CallState | null> {
    const nodes = await nodesOf(profile)
    return nodes === null ? null : toState(profile, nodes)
  }

  /** Polls until `done` holds. 'unreadable' means the last look could not read the state at all. */
  async function settle(profile: AppProfile, done: (s: CallState) => boolean | null): Promise<'ok' | 'mismatch' | 'unreadable'> {
    let last: 'mismatch' | 'unreadable' = 'unreadable'
    for (let i = 0; i < attempts; i += 1) {
      if (i > 0 && settleMs > 0) await sleep(settleMs)
      const state = await readState(profile)
      const verdict = state === null ? null : done(state)
      if (verdict === true) return 'ok'
      last = verdict === null ? 'unreadable' : 'mismatch'
    }
    return last
  }

  async function guardProvider(provider: Provider): Promise<void> {
    if (provider === 'meet' && !(await deps.browser.ownsMeetTab())) {
      throw new Stop(
        'E_UNSUPPORTED',
        'Google Meet is only driven in a tab the agent browser already owns; open the meeting through the agent browser or use the Meet page yourself',
      )
    }
  }

  async function withLock<T>(ctx: ToolContext, body: (step: <R>(fn: () => Promise<R>) => Promise<R>) => Promise<T>): Promise<T> {
    const acquired = await deps.inputLock.acquire()
    if (!acquired.ok) {
      throw new Stop('E_DENIED', acquired.explanation ?? `the input lock is not available (${acquired.reason}); the user may be using the keyboard or mouse`)
    }
    const lease: InputLockLeasePort = acquired.lease
    try {
      return await body(async (fn) => {
        if (ctx.signal?.aborted) throw new Stop('E_TIMEOUT', 'the call was cancelled before the next step')
        if (!(await lease.check())) throw new Stop('E_DENIED', 'physical input took control back; stopped before the next step')
        return fn()
      })
    } finally {
      lease.release()
    }
  }

  async function guarded(id: string, dryRun: boolean, body: () => Promise<ToolResultBody>): Promise<ToolResultBody> {
    try {
      const out = await body()
      logger.info(id, { ok: out.ok, dry_run: dryRun, code: out.error?.code })
      return out
    } catch (error) {
      if (error instanceof Stop) {
        logger.info(id, { ok: false, dry_run: dryRun, code: error.code })
        return failure(dryRun, error.code, error.message)
      }
      if (error instanceof PortUnavailableError) {
        logger.info(id, { ok: false, dry_run: dryRun, code: 'E_UNSUPPORTED' })
        return failure(dryRun, 'E_UNSUPPORTED', error.message)
      }
      logger.error(id, { code: 'E_PARTIAL' })
      // Port errors may carry window titles or names, so only fixed text leaves.
      return failure(dryRun, 'E_PARTIAL', `${id} failed in the app automation; the state was not confirmed`)
    }
  }

  async function memoized(id: string, ctx: ToolContext, args: unknown, run: () => Promise<ToolResultBody>): Promise<ToolResultBody> {
    if (ctx.dryRun) return guarded(id, true, run)
    if (!ctx.idempotencyKey) return failure(false, 'E_DENIED', `${id} requires an idempotency key`)
    const cacheKey = `${id}:${ctx.idempotencyKey}`
    const print = fingerprint(args)
    const seen = memo.get(cacheKey)
    if (seen) {
      if (seen.fingerprint !== print) return failure(false, 'E_DENIED', 'idempotency key was already used with different arguments')
      return seen.result
    }
    const out = await guarded(id, false, run)
    if (out.ok) memo.set(cacheKey, { fingerprint: print, result: out })
    return out
  }

  /**
   * Outbound actions (join, share) record intent durably before the side
   * effect. A pending record on resume means the first attempt may have
   * landed; `resume` checks the real app state instead of acting again.
   */
  async function durable(
    id: string,
    ctx: ToolContext,
    args: unknown,
    resume: () => Promise<ToolResultBody>,
    run: () => Promise<ToolResultBody>,
  ): Promise<ToolResultBody> {
    if (ctx.dryRun) return guarded(id, true, run)
    if (!ctx.idempotencyKey) return failure(false, 'E_DENIED', `${id} requires an idempotency key`)
    const key = `${id}:${ctx.idempotencyKey}`
    const print = fingerprint(args)
    const seen = deps.store.get(key)
    if (seen) {
      if (seen.fingerprint !== print) return failure(false, 'E_DENIED', 'idempotency key was already used with different arguments')
      if (seen.status === 'done' && seen.outcome) return ToolResultSchema.parse(JSON.parse(seen.outcome))
      const resumed = await guarded(id, false, resume)
      deps.store.complete(key, JSON.stringify(resumed))
      return resumed
    }
    deps.store.begin(key, print)
    const out = await guarded(id, false, run)
    // Not caught: a store failure here is the crash window the resume path covers.
    deps.store.complete(key, JSON.stringify(out))
    return out
  }

  // ---- toggle -----------------------------------------------------------

  async function toggleCore(
    args: z.infer<typeof ToggleArgs>,
    ctx: ToolContext,
  ): Promise<ToolResultBody> {
    const profile = APPS[args.provider]
    const labels = profile[args.device === 'mic' ? 'mic' : 'camera']
    const want = args.state === 'on'
    await guardProvider(args.provider)
    const before = await readState(profile)
    if (before === null) throw new Stop('E_PARTIAL', 'the call controls could not be read, so nothing was changed')
    if (!before.in_call) throw new Stop('E_UNSUPPORTED', `${args.provider} is not in a call`)
    const current = before[args.device]
    if (current === null) throw new Stop('E_PARTIAL', `the ${args.device} state could not be read, so nothing was changed`)
    if (current === want) {
      return result({
        ok: true,
        dry_run: ctx.dryRun,
        before: { [args.device]: current },
        after: { [args.device]: current },
        undo_handle: null,
        undo_unavailable_reason: `the ${args.device} was already ${args.state}`,
      })
    }
    if (ctx.dryRun) {
      return result({
        ok: true,
        dry_run: true,
        before: { [args.device]: current },
        after: { [args.device]: want },
        undo_handle: null,
        undo_unavailable_reason: 'preview only; nothing was changed',
      })
    }
    const verdict = await withLock(ctx, async (step) => {
      const done = (s: CallState) => (s[args.device] === null ? null : s[args.device] === want)
      if (labels.hotkey) {
        await step(() => deps.hotkeys.send(profile.app, labels.hotkey!))
        const first = await settle(profile, done)
        if (first === 'ok') return 'ok' as const
        // Unreadable after a hotkey: pressing again could flip it back, so stop here.
        if (first === 'unreadable') return 'unreadable' as const
      }
      const nodes = await nodesOf(profile)
      const button = nodes === null ? undefined : anyTitled(nodes, [...labels.whenOn, ...labels.whenOff])[0]
      if (!button) return 'unreadable' as const
      await step(() => deps.ax.press(button.ref))
      return settle(profile, done)
    })
    if (verdict === 'unreadable') {
      throw new Stop('E_PARTIAL', `the ${args.device} control was used but its state could not be read back`)
    }
    if (verdict === 'mismatch') throw new Stop('E_TIMEOUT', `the ${args.device} did not change to ${args.state}`)
    const handle = createId('meeting-undo')
    journal.set(handle, { kind: 'toggle', provider: args.provider, device: args.device, state: args.state === 'on' ? 'off' : 'on' })
    return result({
      ok: true,
      dry_run: false,
      before: { [args.device]: current },
      after: { [args.device]: want },
      undo_handle: handle,
    })
  }

  const toggle = defineTool({
    id: 'comms.meeting.toggle',
    description: 'Turn the microphone or camera on or off in Zoom, Teams or Meet and read the state back. Tier 1.',
    tier: 1,
    rungs: ['T4'],
    dry_run: true,
    idempotency_key: 'comms.meeting.toggle:caller-key',
    tier_escalation: [{ trigger: 'media_capture_on', raise_to: 2 }],
    args: ToggleArgs,
    run: (raw, ctx) => {
      const args = ToggleArgs.parse(raw)
      return memoized('comms.meeting.toggle', ctx, args, () => toggleCore(args, ctx))
    },
  })

  // ---- state ------------------------------------------------------------

  const stateTool = defineTool({
    id: 'comms.meeting.state',
    description: 'Read whether a call is active and the real mic, camera and sharing state.',
    tier: 0,
    rungs: ['T4'],
    dry_run: false,
    idempotency_key: 'comms.meeting.state:read-only',
    args: ProviderArgs,
    run: (raw, ctx) => {
      const { provider } = ProviderArgs.parse(raw)
      return guarded('comms.meeting.state', ctx.dryRun, async () => {
        await guardProvider(provider)
        const state = await readState(APPS[provider])
        if (state === null) throw new Stop('E_PARTIAL', 'the call controls could not be read')
        if (state.in_call && (state.mic === null || state.camera === null)) {
          return failure(ctx.dryRun, 'E_PARTIAL', 'part of the call state could not be read', state)
        }
        return result({ ok: true, dry_run: ctx.dryRun, before: null, after: state, undo_handle: null, undo_unavailable_reason: READ_ONLY })
      })
    },
  })

  // ---- leave ------------------------------------------------------------

  const leave = defineTool({
    id: 'comms.meeting.leave',
    description: 'Leave the current call and confirm the call controls are gone. Tier 1.',
    tier: 1,
    rungs: ['T4'],
    dry_run: true,
    idempotency_key: 'comms.meeting.leave:caller-key',
    args: ProviderArgs,
    run: (raw, ctx) => {
      const args = ProviderArgs.parse(raw)
      return memoized('comms.meeting.leave', ctx, args, () =>
        (async () => {
          const profile = APPS[args.provider]
          await guardProvider(args.provider)
          const before = await readState(profile)
          if (before === null) throw new Stop('E_PARTIAL', 'the call controls could not be read, so nothing was changed')
          const undo = 'leaving cannot be undone from here; rejoin with the meeting link'
          if (!before.in_call) {
            return result({ ok: true, dry_run: ctx.dryRun, before: { in_call: false }, after: { in_call: false }, undo_handle: null, undo_unavailable_reason: 'already out of the call' })
          }
          if (ctx.dryRun) {
            return result({ ok: true, dry_run: true, before: { in_call: true }, after: { in_call: false }, undo_handle: null, undo_unavailable_reason: 'preview only; nothing was changed' })
          }
          await withLock(ctx, async (step) => {
            const nodes = await nodesOf(profile)
            const button = nodes === null ? undefined : anyTitled(nodes, profile.leaveButtons)[0]
            if (!button) throw new Stop('E_PARTIAL', 'the leave control disappeared before it could be used')
            await step(() => deps.ax.press(button.ref))
            if (profile.leaveConfirm.length > 0) {
              const next = await nodesOf(profile)
              const confirm = next === null ? undefined : anyTitled(next, profile.leaveConfirm)[0]
              if (confirm) await step(() => deps.ax.press(confirm.ref))
            }
          })
          const verdict = await settle(profile, (s) => !s.in_call)
          if (verdict === 'unreadable') throw new Stop('E_PARTIAL', 'leave was pressed but the call state could not be read back')
          if (verdict === 'mismatch') throw new Stop('E_TIMEOUT', 'the call controls are still present after leaving')
          return result({ ok: true, dry_run: false, before: { in_call: true }, after: { in_call: false }, undo_handle: null, undo_unavailable_reason: undo })
        })(),
      )
    },
  })

  // ---- share ------------------------------------------------------------

  async function pickShareTarget(profile: AppProfile, args: z.infer<typeof ShareArgs>, nodes: AxNode[]): Promise<AxNode> {
    let candidates: AxNode[]
    if (args.target === 'screen') {
      candidates = anyTitled(nodes, profile.screenEntries)
    } else {
      const app = norm(args.app!)
      candidates = nodes.filter((n) => norm(n.title).includes(app) && !titled(n, profile.shareConfirm) && !titled(n, profile.shareButton))
      if (args.window_title) candidates = candidates.filter((n) => norm(n.title).includes(norm(args.window_title!)))
    }
    if (candidates.length === 0) throw new Stop('E_UNSUPPORTED', 'the share picker did not offer the requested screen or window')
    if (candidates.length > 1) {
      throw new Stop('E_DENIED', 'more than one window matches; name the window_title so the right one is shared')
    }
    const chosen = candidates[0]!
    if (CREDENTIAL_TITLE.test(chosen.title)) {
      throw new Stop('E_DENIED', 'that window looks like it shows credentials, so it will not be shared')
    }
    return chosen
  }

  async function shareRun(args: z.infer<typeof ShareArgs>, ctx: ToolContext): Promise<ToolResultBody> {
    const profile = APPS[args.provider]
    if (args.window_title && CREDENTIAL_TITLE.test(args.window_title)) {
      throw new Stop('E_DENIED', 'that window looks like it shows credentials, so it will not be shared')
    }
    await guardProvider(args.provider)
    const before = await readState(profile)
    if (before === null) throw new Stop('E_PARTIAL', 'the call controls could not be read, so nothing was changed')
    if (!before.in_call) throw new Stop('E_UNSUPPORTED', `${args.provider} is not in a call`)
    if (before.sharing) throw new Stop('E_DENIED', 'a share is already active; stop it in the app first')
    const target = args.target === 'screen' ? { target: 'screen' } : { target: 'window', app: args.app, window_title: args.window_title ?? null }
    if (ctx.dryRun) {
      return result({ ok: true, dry_run: true, before: { sharing: false }, after: { sharing: true, ...target }, undo_handle: null, undo_unavailable_reason: 'preview only; nothing was changed' })
    }
    await withLock(ctx, async (step) => {
      const nodes = await nodesOf(profile)
      const button = nodes === null ? undefined : anyTitled(nodes, profile.shareButton)[0]
      if (!button) throw new Stop('E_PARTIAL', 'the share control could not be found')
      await step(() => deps.ax.press(button.ref))
      const picker = await nodesOf(profile)
      if (picker === null) throw new Stop('E_PARTIAL', 'the share picker could not be read')
      try {
        const chosen = await pickShareTarget(profile, args, picker)
        await step(() => deps.ax.press(chosen.ref))
      } catch (error) {
        // Close the picker so a refused share does not leave it open over the call.
        await deps.hotkeys.send(profile.app, 'escape').catch(() => undefined)
        throw error
      }
      const after = await nodesOf(profile)
      const confirm = after === null ? undefined : anyTitled(after, profile.shareConfirm)[0]
      if (confirm) await step(() => deps.ax.press(confirm.ref))
    })
    const verdict = await settle(profile, (s) => s.sharing)
    if (verdict === 'unreadable') throw new Stop('E_PARTIAL', 'the share was started but the sharing indicator could not be read')
    if (verdict === 'mismatch') throw new Stop('E_TIMEOUT', 'the sharing indicator did not appear')
    const handle = createId('meeting-undo')
    journal.set(handle, { kind: 'stop_share', provider: args.provider })
    return result({
      ok: true,
      dry_run: false,
      before: { sharing: false },
      after: { sharing: true, ...target },
      undo_handle: handle,
    })
  }

  const share = defineTool({
    id: 'comms.meeting.share',
    description: 'Share the screen or one app window into the call under the input lock, then verify the sharing indicator. Tier 2.',
    tier: 2,
    rungs: ['T4', 'T5'],
    dry_run: true,
    idempotency_key: 'comms.meeting.share:caller-key',
    args: ShareArgs,
    run: (raw, ctx) => {
      const args = ShareArgs.parse(raw)
      const resume = () =>
        (async () => {
          const state = await readState(APPS[args.provider])
          if (state === null) throw new Stop('E_PARTIAL', 'an earlier attempt may have started a share; its state cannot be read, so nothing was repeated')
          if (state.sharing) {
            return result({ ok: true, dry_run: false, before: null, after: { sharing: true }, undo_handle: null, undo_unavailable_reason: 'the earlier attempt is not journaled; use comms.meeting.stop_share' })
          }
          throw new Stop('E_PARTIAL', 'an earlier attempt may have run and no share is showing; nothing was repeated, retry with a new key')
        })()
      return durable('comms.meeting.share', ctx, args, resume, () => shareRun(args, ctx))
    },
  })

  // ---- stop_share -------------------------------------------------------

  async function stopShareCore(provider: Provider, ctx: ToolContext): Promise<ToolResultBody> {
    const profile = APPS[provider]
    await guardProvider(provider)
    const before = await readState(profile)
    if (before === null) throw new Stop('E_PARTIAL', 'the call controls could not be read, so nothing was changed')
    if (!before.sharing) {
      return result({ ok: true, dry_run: ctx.dryRun, before: { sharing: false }, after: { sharing: false }, undo_handle: null, undo_unavailable_reason: 'no share was active' })
    }
    if (ctx.dryRun) {
      return result({ ok: true, dry_run: true, before: { sharing: true }, after: { sharing: false }, undo_handle: null, undo_unavailable_reason: 'preview only; nothing was changed' })
    }
    await withLock(ctx, async (step) => {
      const nodes = await nodesOf(profile)
      const button = nodes === null ? undefined : anyTitled(nodes, profile.stopShareButtons)[0]
      if (!button) throw new Stop('E_PARTIAL', 'the stop-share control could not be found')
      await step(() => deps.ax.press(button.ref))
    })
    const verdict = await settle(profile, (s) => !s.sharing)
    if (verdict === 'unreadable') throw new Stop('E_PARTIAL', 'stop share was pressed but the sharing indicator could not be read')
    if (verdict === 'mismatch') throw new Stop('E_TIMEOUT', 'the sharing indicator is still showing')
    return result({
      ok: true,
      dry_run: false,
      before: { sharing: true },
      after: { sharing: false },
      undo_handle: null,
      undo_unavailable_reason: 'start a new share with comms.meeting.share',
    })
  }

  const stopShare = defineTool({
    id: 'comms.meeting.stop_share',
    description: 'Stop the active screen or window share and verify the sharing indicator is gone. Tier 1.',
    tier: 1,
    rungs: ['T4'],
    dry_run: true,
    idempotency_key: 'comms.meeting.stop_share:caller-key',
    args: ProviderArgs,
    run: (raw, ctx) => {
      const args = ProviderArgs.parse(raw)
      return memoized('comms.meeting.stop_share', ctx, args, () => stopShareCore(args.provider, ctx))
    },
  })

  // ---- join -------------------------------------------------------------

  const join = defineTool({
    id: 'comms.meeting.join',
    description:
      'Join a Zoom, Teams or Meet meeting from an https link, mic and camera off. Tier 2: the link is an exact target and a link taken from untrusted content needs confirmation.',
    tier: 2,
    rungs: ['T0', 'T4'],
    dry_run: true,
    idempotency_key: 'comms.meeting.join:caller-key',
    args: JoinArgs,
    run: (raw, ctx) => {
      const args = JoinArgs.parse(raw)
      const link = parseMeetingLink(args.url)
      if (!link) {
        return Promise.resolve(failure(ctx.dryRun, 'E_DENIED', 'only https Zoom, Teams and Google Meet meeting links are accepted'))
      }
      const profile = APPS[link.provider]
      const resume = () =>
        (async () => {
          const state = await readState(profile)
          if (state?.in_call) {
            return result({ ok: true, dry_run: false, before: null, after: { provider: link.provider, in_call: true }, undo_handle: null, undo_unavailable_reason: 'leave with comms.meeting.leave' })
          }
          throw new Stop('E_PARTIAL', 'an earlier attempt may have opened the link; it was not opened again and the call is not confirmed, retry with a new key')
        })()
      const run = async () => {
        // Meeting links carry passcodes, so only provider and host appear in any output.
        if (ctx.dryRun) {
          return result({
            ok: true,
            dry_run: true,
            before: null,
            after: { provider: link.provider, host: link.host, will_open_scheme: link.openUrl.split(':')[0], mic: 'off', camera: 'off' },
            undo_handle: null,
            undo_unavailable_reason: 'preview only; nothing was changed',
          })
        }
        await deps.opener.open(link.openUrl)
        await guardProvider(link.provider).catch((e: unknown) => {
          if (e instanceof Stop) throw new Stop('E_PARTIAL', `the link was opened but ${e.message}`)
          throw e
        })
        let prejoin: AxNode[] | null = null
        for (let i = 0; i < attempts && prejoin === null; i += 1) {
          if (i > 0 && settleMs > 0) await sleep(settleMs)
          const nodes = await nodesOf(profile)
          if (nodes && anyTitled(nodes, profile.joinButtons).length > 0) prejoin = nodes
        }
        if (prejoin === null) throw new Stop('E_PARTIAL', 'the link was opened but the pre-join screen was not found')
        await withLock(ctx, async (step) => {
          if (args.display_name && profile.nameField) {
            const field = prejoin!.find((n) => n.role === 'AXTextField')
            if (field) await step(() => deps.ax.setValue(field.ref, args.display_name!))
          }
          for (const device of ['mic', 'camera'] as const) {
            const current = readToggle(prejoin!, profile[device])
            if (current === null) throw new Stop('E_PARTIAL', `the pre-join ${device} state could not be read, so the join was not attempted`)
            if (!current) continue
            const labels = profile[device]
            const button = anyTitled(prejoin!, labels.whenOn)[0]!
            await step(() => deps.ax.press(button.ref))
            const reread = await nodesOf(profile)
            const now = reread === null ? null : readToggle(reread, labels)
            if (now === null) throw new Stop('E_PARTIAL', `the ${device} was pressed but its state could not be read back`)
            if (now) throw new Stop('E_TIMEOUT', `the ${device} would not turn off before joining`)
            prejoin = reread
          }
          const joinButton = anyTitled(prejoin!, profile.joinButtons)[0]
          if (!joinButton) throw new Stop('E_PARTIAL', 'the join control disappeared')
          await step(() => deps.ax.press(joinButton.ref))
        })
        const verdict = await settle(profile, (s) => s.in_call)
        if (verdict === 'unreadable') throw new Stop('E_PARTIAL', 'join was pressed but the call state could not be read back')
        if (verdict === 'mismatch') throw new Stop('E_TIMEOUT', 'the app did not enter the call')
        return result({
          ok: true,
          dry_run: false,
          before: { in_call: false },
          after: { provider: link.provider, in_call: true },
          undo_handle: null,
          undo_unavailable_reason: 'leave with comms.meeting.leave',
        })
      }
      return durable('comms.meeting.join', ctx, args, resume, run)
    },
  })

  const tools = [join, toggle, share, stopShare, leave, stateTool]
  for (const tool of tools) {
    CapabilitySchema.parse({
      id: tool.id,
      tier: tool.tier,
      rungs: [...tool.rungs],
      dry_run: tool.dry_run,
      idempotency_key: tool.idempotency_key,
      tier_escalation: [...tool.tier_escalation],
    })
  }

  return {
    tools,
    async undo(handle, signal) {
      const entry = journal.get(handle)
      if (!entry) return failure(false, 'E_UNSUPPORTED', 'unknown or already-used undo handle')
      const ctx: ToolContext = { dryRun: false, idempotencyKey: undefined, signal }
      const run =
        entry.kind === 'toggle'
          ? () => toggleCore({ provider: entry.provider, device: entry.device, state: entry.state }, ctx)
          : () => stopShareCore(entry.provider, ctx)
      const out = await guarded('comms.meeting.undo', false, run)
      if (out.ok) journal.delete(handle)
      return out
    },
  }
}
