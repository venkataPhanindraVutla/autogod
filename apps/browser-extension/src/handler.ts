import type { ChromeApi, ChromeTab, ChromeTabGroup } from './chrome-types.js'

export type ExtErrorCode = 'E_DENIED' | 'E_UNSUPPORTED'

/** Failures the host maps onto contract error codes. Messages are fixed text. */
export class ExtError extends Error {
  readonly code: ExtErrorCode
  constructor(code: ExtErrorCode, message: string) {
    super(message)
    this.name = 'ExtError'
    this.code = code
  }
}

export interface TabInfo {
  id: number
  windowId: number
  index: number
  title: string
  url: string
  pinned: boolean
  active: boolean
  groupId: number
  incognito: boolean
}

export interface GroupInfo {
  id: number
  windowId: number
  title: string
  color: string
  collapsed: boolean
}

const NO_GROUP = -1
const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange']
const MAX_IDS = 200

function toInfo(tab: ChromeTab): TabInfo {
  return {
    id: tab.id ?? -1,
    windowId: tab.windowId,
    index: tab.index,
    title: tab.title ?? '',
    url: tab.url ?? '',
    pinned: tab.pinned,
    active: tab.active,
    groupId: tab.groupId,
    incognito: tab.incognito,
  }
}

function toGroup(group: ChromeTabGroup): GroupInfo {
  return { id: group.id, windowId: group.windowId, title: group.title ?? '', color: group.color, collapsed: group.collapsed }
}

type Rec = Record<string, unknown>

function rec(value: unknown): Rec {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ExtError('E_UNSUPPORTED', 'params must be an object')
  return value as Rec
}

function int(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw new ExtError('E_UNSUPPORTED', 'expected an integer id')
  return value
}

function ids(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_IDS) throw new ExtError('E_UNSUPPORTED', 'expected 1 to 200 tab ids')
  return value.map(int)
}

function httpUrl(value: unknown): string {
  if (typeof value !== 'string') throw new ExtError('E_UNSUPPORTED', 'url must be a string')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw new ExtError('E_UNSUPPORTED', 'url is not valid')
  }
  // Second line of defence: the host already checked, the extension never trusts that.
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ExtError('E_UNSUPPORTED', 'only http and https urls are allowed')
  return value
}

/** Every method the host may call. Anything else is rejected, never forwarded. */
export const METHODS = [
  'tabs.list',
  'tabs.get',
  'tabs.open',
  'tabs.close',
  'tabs.reopen',
  'tabs.focus',
  'tabs.pin',
  'tabs.group',
  'tabs.ungroup',
  'windows.incognito',
] as const

export function createHandler(chrome: ChromeApi): (method: string, params: unknown) => Promise<unknown> {
  async function getTabs(tabIds: number[]): Promise<TabInfo[]> {
    const out: TabInfo[] = []
    for (const id of tabIds) {
      try {
        out.push(toInfo(await chrome.tabs.get(id)))
      } catch {
        throw new ExtError('E_DENIED', 'a tab is not open any more')
      }
    }
    return out
  }

  async function groupsOf(tabs: TabInfo[]): Promise<GroupInfo[]> {
    const seen = new Set(tabs.map((t) => t.groupId).filter((g) => g !== NO_GROUP))
    const out: GroupInfo[] = []
    for (const id of seen) {
      try {
        out.push(toGroup(await chrome.tabGroups.get(id)))
      } catch {
        // the group vanished with its tabs
      }
    }
    return out
  }

  const methods: Record<string, (params: Rec) => Promise<unknown>> = {
    async 'tabs.list'(p) {
      const query: Rec = {}
      if (p.windowId !== undefined) query.windowId = int(p.windowId)
      const tabs = (await chrome.tabs.query(query)).map(toInfo)
      const groups = (await chrome.tabGroups.query({})).map(toGroup)
      return { tabs, groups }
    },
    async 'tabs.get'(p) {
      const tabs = await getTabs(ids(p.tabIds))
      return { tabs, groups: await groupsOf(tabs) }
    },
    async 'tabs.open'(p) {
      const props: Rec = { url: httpUrl(p.url), active: p.active !== false, pinned: p.pinned === true }
      if (p.windowId !== undefined) props.windowId = int(p.windowId)
      return { tab: toInfo(await chrome.tabs.create(props)) }
    },
    async 'tabs.close'(p) {
      const tabIds = ids(p.tabIds)
      const closed = await getTabs(tabIds)
      await chrome.tabs.remove(tabIds)
      return { closed }
    },
    async 'tabs.reopen'(p) {
      const items = p.items
      if (!Array.isArray(items) || items.length === 0 || items.length > MAX_IDS) throw new ExtError('E_UNSUPPORTED', 'expected 1 to 200 items')
      const reopened: TabInfo[] = []
      for (const raw of items) {
        const item = rec(raw)
        // sessions.restore brings back history and form state; only present with the optional permission.
        if (chrome.sessions && typeof item.sessionId === 'string') {
          await chrome.sessions.restore(item.sessionId)
          continue
        }
        const props: Rec = { url: httpUrl(item.url), active: false, pinned: item.pinned === true }
        if (item.windowId !== undefined) props.windowId = int(item.windowId)
        if (item.index !== undefined) props.index = int(item.index)
        try {
          reopened.push(toInfo(await chrome.tabs.create(props)))
        } catch {
          // window gone: fall back to the current window
          delete props.windowId
          reopened.push(toInfo(await chrome.tabs.create(props)))
        }
      }
      return { reopened, sessions: chrome.sessions !== undefined }
    },
    async 'tabs.focus'(p) {
      const id = int(p.tabId)
      const [tab] = await getTabs([id])
      await chrome.tabs.update(id, { active: true })
      await chrome.windows.update(tab!.windowId, { focused: true })
      return { tab: (await getTabs([id]))[0] }
    },
    async 'tabs.pin'(p) {
      const id = int(p.tabId)
      if (typeof p.pinned !== 'boolean') throw new ExtError('E_UNSUPPORTED', 'pinned must be a boolean')
      await getTabs([id])
      await chrome.tabs.update(id, { pinned: p.pinned })
      return { tab: (await getTabs([id]))[0] }
    },
    async 'tabs.group'(p) {
      const tabIds = p.tabIds === undefined ? [] : ids(p.tabIds)
      let groupId: number | undefined = p.groupId === undefined ? undefined : int(p.groupId)
      if (groupId !== undefined) {
        try {
          await chrome.tabGroups.get(groupId)
        } catch {
          throw new ExtError('E_DENIED', 'the tab group no longer exists')
        }
      }
      if (tabIds.length > 0) {
        await getTabs(tabIds)
        groupId = await chrome.tabs.group(groupId === undefined ? { tabIds } : { tabIds, groupId })
      }
      if (groupId === undefined) throw new ExtError('E_UNSUPPORTED', 'give tab ids or a group id')
      const update: Rec = {}
      if (p.title !== undefined) {
        if (typeof p.title !== 'string' || p.title.length > 200) throw new ExtError('E_UNSUPPORTED', 'title must be a short string')
        update.title = p.title
      }
      if (p.color !== undefined) {
        if (typeof p.color !== 'string' || !COLORS.includes(p.color)) throw new ExtError('E_UNSUPPORTED', 'color is not a tab group color')
        update.color = p.color
      }
      if (p.collapsed !== undefined) {
        if (typeof p.collapsed !== 'boolean') throw new ExtError('E_UNSUPPORTED', 'collapsed must be a boolean')
        update.collapsed = p.collapsed
      }
      if (Object.keys(update).length > 0) await chrome.tabGroups.update(groupId, update)
      return { group: toGroup(await chrome.tabGroups.get(groupId)) }
    },
    async 'tabs.ungroup'(p) {
      const tabIds = ids(p.tabIds)
      await getTabs(tabIds)
      await chrome.tabs.ungroup(tabIds)
      return { ungrouped: tabIds }
    },
    async 'windows.incognito'(p) {
      if (!(await chrome.extension.isAllowedIncognitoAccess())) {
        throw new ExtError(
          'E_DENIED',
          'the extension is not allowed in incognito: open chrome://extensions (edge://extensions), choose Details on Omnis Bridge and turn on "Allow in Incognito"',
        )
      }
      const info: Rec = { incognito: true }
      if (p.url !== undefined) info.url = httpUrl(p.url)
      const win = await chrome.windows.create(info)
      return { windowId: win.id ?? -1, tabs: (win.tabs ?? []).map(toInfo) }
    },
  }

  return async (method, params) => {
    const fn = Object.hasOwn(methods, method) ? methods[method] : undefined
    if (!fn) throw new ExtError('E_UNSUPPORTED', 'unknown method')
    return fn(params === undefined ? {} : rec(params))
  }
}
