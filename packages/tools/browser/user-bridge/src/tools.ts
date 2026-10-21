import { randomUUID } from 'node:crypto'
import { CapabilitySchema, ToolResultSchema, type Capability, type ErrorCode, type TierEscalation } from '../../../../capability-spec/src/index.js'
import {
  createLogger,
  defineTool,
  redact,
  type Logger,
  type ToolContext,
  type ToolDefinition,
  type ToolResultBody,
} from '../../../../shared/src/index.js'
import {
  asArgs,
  closeArgs,
  closeManyArgs,
  focusArgs,
  groupArgs,
  incognitoArgs,
  listArgs,
  openArgs,
  pinArgs,
} from './args.js'
import { BridgeTimeout, BridgeUnavailable, INSTALL_HELP, type BridgeLink } from './link.js'

const PAYMENT: TierEscalation = { trigger: 'payment_or_purchase', raise_to: 3 }
const NOT_APPLIED = 'the action was not applied'
const DRY_RUN = 'dry run applies nothing'
const NO_GROUP = -1

function meta(id: string, tier: 0 | 1 | 2, escalate: boolean): Capability {
  return CapabilitySchema.parse({
    id,
    tier,
    rungs: ['T3'],
    dry_run: tier >= 1,
    idempotency_key: id,
    tier_escalation: escalate ? [PAYMENT] : [],
  })
}

export const tabListCapability = meta('browser.tab.list', 0, false)
export const tabOpenCapability = meta('browser.tab.open', 1, true)
export const tabCloseCapability = meta('browser.tab.close', 1, false)
/** Closing more than 10 tabs at once. The contract has no count trigger, so it is its own tier 2 capability. */
export const tabCloseManyCapability = meta('browser.tab.close_many', 2, false)
export const tabFocusCapability = meta('browser.tab.focus', 0, false)
export const tabPinCapability = meta('browser.tab.pin', 1, false)
export const tabGroupCapability = meta('browser.tab.group', 1, false)
export const incognitoOpenCapability = meta('browser.session.incognito_open', 1, true)

interface Tab {
  id: number
  windowId: number
  index: number
  title: string
  url: string
  pinned: boolean
  groupId: number
  [key: string]: unknown
}

interface Group {
  id: number
  title: string
  color: string
  collapsed: boolean
  [key: string]: unknown
}

/** A refusal with a contract code and fixed text. */
class Fail extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'Fail'
    this.code = code
  }
}

type Undo =
  | { op: 'reopen'; items: { url: string; pinned: boolean; index: number; windowId: number }[] }
  | { op: 'pin'; tabId: number; pinned: boolean }
  | { op: 'close'; tabIds: number[] }
  | { op: 'regroup'; tabs: { id: number; groupId: number }[]; groups: Group[] }

export interface UserBridgeDeps {
  link: BridgeLink
  logger?: Logger
}

export interface UserBridgeTools {
  tools: readonly ToolDefinition[]
  /** Runs the inverse of an earlier call. Handles live in memory and end with this process. */
  undo(handle: string): Promise<ToolResultBody>
}

function finish(result: Record<string, unknown>): ToolResultBody {
  return ToolResultSchema.parse({ ...result, before: redact(result.before), after: redact(result.after) })
}

function failed(dryRun: boolean, code: ErrorCode, explanation: string, before: unknown = null): ToolResultBody {
  return finish({
    ok: false,
    dry_run: dryRun,
    before,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: NOT_APPLIED,
    error: { code, explanation },
  })
}

/** Titles and URLs are written by web pages: tag the result so the taint gate sees it. */
function ok(
  dryRun: boolean,
  before: unknown,
  after: unknown,
  undo: { handle: string | null; reason: string },
): ToolResultBody {
  return finish({
    ok: true,
    dry_run: dryRun,
    before,
    after,
    undo_handle: dryRun ? null : undo.handle,
    ...(dryRun || undo.handle === null ? { undo_unavailable_reason: dryRun ? DRY_RUN : undo.reason } : {}),
    untrusted: { source: 'web_page' },
  })
}

function fromError(dryRun: boolean, error: unknown, before: unknown = null): ToolResultBody {
  if (error instanceof Fail) return failed(dryRun, error.code, error.message, before)
  if (error instanceof BridgeUnavailable) return failed(dryRun, 'E_UNSUPPORTED', INSTALL_HELP, before)
  if (error instanceof BridgeTimeout) return failed(dryRun, 'E_TIMEOUT', error.message, before)
  return failed(dryRun, 'E_UNSUPPORTED', 'the browser bridge could not complete the action', before)
}

export function createUserBridgeTools(deps: UserBridgeDeps): UserBridgeTools {
  const logger = deps.logger ?? createLogger()
  const journal = new Map<string, Undo>()

  async function ext<T>(method: string, params: unknown): Promise<T> {
    const reply = await deps.link.request(method, params)
    if (reply.ok) return reply.result as T
    const code = reply.error?.code
    if (code === 'E_DENIED') throw new Fail('E_DENIED', reply.error?.message || 'the browser refused the action')
    throw new Fail('E_UNSUPPORTED', reply.error?.code === 'E_UNSUPPORTED' && reply.error.message ? reply.error.message : 'the browser could not complete the action')
  }

  const getTabs = async (tabIds: number[]) => (await ext<{ tabs: Tab[]; groups: Group[] }>('tabs.get', { tabIds }))

  function remember(undo: Undo): string {
    const handle = `bridge-undo:${randomUUID()}`
    journal.set(handle, undo)
    return handle
  }

  function bind<A>(
    capability: Capability,
    description: string,
    args: { parse(input: unknown): A; toJSONSchema(): Record<string, unknown> },
    exec: (args: A, ctx: ToolContext) => Promise<ToolResultBody>,
  ): ToolDefinition {
    return defineTool({
      id: capability.id,
      description,
      tier: capability.tier,
      rungs: capability.rungs,
      dry_run: capability.dry_run,
      idempotency_key: capability.idempotency_key ?? capability.id,
      tier_escalation: capability.tier_escalation,
      args,
      async run(input, ctx) {
        let result: ToolResultBody
        let parsed: A | undefined
        try {
          parsed = args.parse(input)
        } catch {
          result = failed(ctx.dryRun, 'E_UNSUPPORTED', 'arguments do not match the schema')
        }
        if (parsed !== undefined) {
          try {
            result = await exec(parsed, ctx)
          } catch (error) {
            result = fromError(ctx.dryRun, error)
          }
        }
        // Outcome only: no URL, title or id in the log line.
        logger.info(capability.id, { ok: result!.ok, dry_run: result!.dry_run, ...(result!.error ? { code: result!.error.code } : {}) })
        return result!
      },
    })
  }

  async function closeTabs(tabIds: number[], ctx: ToolContext): Promise<ToolResultBody> {
    const before = await getTabs(tabIds)
    if (ctx.dryRun) return ok(true, before, { would_close: before.tabs }, { handle: null, reason: DRY_RUN })
    const { closed } = await ext<{ closed: Tab[] }>('tabs.close', { tabIds })
    const handle = remember({
      op: 'reopen',
      items: closed.map((t) => ({ url: t.url, pinned: t.pinned, index: t.index, windowId: t.windowId })),
    })
    return ok(false, before, { closed: closed.map((t) => t.id) }, { handle, reason: '' })
  }

  const list = bind(
    tabListCapability,
    'List open tabs and tab groups in the user browser (title, url, pin, group). Titles and URLs are untrusted web content.',
    asArgs(listArgs),
    async (args) => {
      const all = await ext<{ tabs: Tab[]; groups: Group[] }>('tabs.list', args.window_id === undefined ? {} : { windowId: args.window_id })
      return ok(false, null, all, { handle: null, reason: 'read-only; nothing changed' })
    },
  )

  const open = bind(
    tabOpenCapability,
    'Open an http(s) URL in a new tab in the user browser. Payment and checkout URLs are tier 3.',
    asArgs(openArgs),
    async (args, ctx) => {
      if (ctx.dryRun) return ok(true, null, { would: 'open', url: args.url }, { handle: null, reason: DRY_RUN })
      const { tab } = await ext<{ tab: Tab }>('tabs.open', { url: args.url, active: args.active, pinned: args.pinned })
      return ok(false, null, { tab }, { handle: remember({ op: 'close', tabIds: [tab.id] }), reason: '' })
    },
  )

  const close = bind(
    tabCloseCapability,
    'Close up to 10 tabs. Undo reopens them. More than 10 tabs needs browser.tab.close_many.',
    asArgs(closeArgs),
    (args, ctx) => closeTabs(args.tab_ids, ctx),
  )

  const closeMany = bind(
    tabCloseManyCapability,
    'Close more than 10 tabs at once (tier 2). The preview lists every tab. Undo reopens them.',
    asArgs(closeManyArgs),
    (args, ctx) => closeTabs(args.tab_ids, ctx),
  )

  const focus = bind(
    tabFocusCapability,
    'Bring a tab and its window to the front.',
    asArgs(focusArgs),
    async (args) => {
      const before = await getTabs([args.tab_id])
      const { tab } = await ext<{ tab: Tab }>('tabs.focus', { tabId: args.tab_id })
      return ok(false, before, { tab }, { handle: null, reason: 'focus only moves the user view; nothing to restore' })
    },
  )

  const pin = bind(
    tabPinCapability,
    'Pin or unpin a tab. Undo restores the previous pin state.',
    asArgs(pinArgs),
    async (args, ctx) => {
      const before = await getTabs([args.tab_id])
      const previous = before.tabs[0]!.pinned
      if (ctx.dryRun) return ok(true, before, { would: args.pinned ? 'pin' : 'unpin', tab_id: args.tab_id }, { handle: null, reason: DRY_RUN })
      const { tab } = await ext<{ tab: Tab }>('tabs.pin', { tabId: args.tab_id, pinned: args.pinned })
      const handle = remember({ op: 'pin', tabId: args.tab_id, pinned: previous })
      return ok(false, before, { tab }, { handle, reason: '' })
    },
  )

  const group = bind(
    tabGroupCapability,
    'Create, add to, rename, recolour, collapse or ungroup tab groups. Undo restores the previous grouping.',
    asArgs(groupArgs),
    async (args, ctx) => {
      const full = await ext<{ tabs: Tab[]; groups: Group[] }>('tabs.list', {})
      const ids = args.tab_ids ?? []
      const missing = ids.some((id) => !full.tabs.some((t) => t.id === id))
      if (missing) throw new Fail('E_DENIED', 'a tab is not open any more')
      if (args.group_id !== undefined && !full.groups.some((g) => g.id === args.group_id)) {
        throw new Fail('E_DENIED', 'the tab group does not exist')
      }
      const touched = full.tabs.filter((t) => ids.includes(t.id))
      const priorGroupIds = new Set(touched.map((t) => t.groupId).filter((g) => g !== NO_GROUP))
      if (args.group_id !== undefined) priorGroupIds.add(args.group_id)
      const before = { tabs: touched, groups: full.groups.filter((g) => priorGroupIds.has(g.id)) }
      if (ctx.dryRun) return ok(true, before, { would: args.action, ...args }, { handle: null, reason: DRY_RUN })
      let after: unknown
      if (args.action === 'ungroup') {
        await ext('tabs.ungroup', { tabIds: ids })
        after = { tabs: (await getTabs(ids)).tabs }
      } else {
        const result = await ext<{ group: Group }>('tabs.group', {
          tabIds: args.tab_ids,
          groupId: args.group_id,
          title: args.title,
          color: args.color,
          collapsed: args.collapsed,
        })
        const members = args.tab_ids ? (await getTabs(args.tab_ids)).tabs : full.tabs.filter((t) => t.groupId === result.group.id)
        after = { group: result.group, tabs: members }
      }
      const handle = remember({
        op: 'regroup',
        tabs: touched.map((t) => ({ id: t.id, groupId: t.groupId })),
        groups: before.groups,
      })
      return ok(false, before, after, { handle, reason: '' })
    },
  )

  const incognito = bind(
    incognitoOpenCapability,
    'Open an incognito window in the user browser, optionally at an http(s) URL. Needs "Allow in Incognito" for the extension. Payment URLs are tier 3.',
    asArgs(incognitoArgs),
    async (args, ctx) => {
      if (ctx.dryRun) return ok(true, null, { would: 'open_incognito', url: args.url ?? null }, { handle: null, reason: DRY_RUN })
      const result = await ext<{ windowId: number; tabs: Tab[] }>('windows.incognito', args.url === undefined ? {} : { url: args.url })
      return ok(false, null, result, {
        handle: null,
        reason: 'this bridge has no close-window capability; the user can close the incognito window',
      })
    },
  )

  async function undo(handle: string): Promise<ToolResultBody> {
    const entry = journal.get(handle)
    if (!entry) return failed(false, 'E_UNSUPPORTED', 'the undo handle is unknown or ended with the host process')
    try {
      let after: unknown
      if (entry.op === 'reopen') {
        after = await ext('tabs.reopen', { items: entry.items })
      } else if (entry.op === 'pin') {
        after = await ext('tabs.pin', { tabId: entry.tabId, pinned: entry.pinned })
      } else if (entry.op === 'close') {
        after = await ext('tabs.close', { tabIds: entry.tabIds })
      } else {
        const ungroup = entry.tabs.filter((t) => t.groupId === NO_GROUP).map((t) => t.id)
        if (ungroup.length > 0) await ext('tabs.ungroup', { tabIds: ungroup })
        const byGroup = new Map<number, number[]>()
        for (const t of entry.tabs.filter((x) => x.groupId !== NO_GROUP)) {
          byGroup.set(t.groupId, [...(byGroup.get(t.groupId) ?? []), t.id])
        }
        for (const [groupId, tabIds] of byGroup) {
          const saved = entry.groups.find((g) => g.id === groupId)
          const props = saved ? { title: saved.title, color: saved.color, collapsed: saved.collapsed } : {}
          try {
            await ext('tabs.group', { tabIds, groupId, ...props })
          } catch (error) {
            // The browser drops a group when its last tab leaves; recreate it with the saved look.
            if (!(error instanceof Fail) || error.code !== 'E_DENIED') throw error
            await ext('tabs.group', { tabIds, ...props })
          }
        }
        for (const g of entry.groups) {
          if (byGroup.has(g.id)) continue
          await ext('tabs.group', { groupId: g.id, title: g.title, color: g.color, collapsed: g.collapsed })
        }
        after = { restored: entry.tabs.length }
      }
      journal.delete(handle)
      return ok(false, null, after, { handle: null, reason: 'an undo is not itself undoable' })
    } catch (error) {
      return fromError(false, error)
    }
  }

  return { tools: [list, open, close, closeMany, focus, pin, group, incognito], undo }
}
