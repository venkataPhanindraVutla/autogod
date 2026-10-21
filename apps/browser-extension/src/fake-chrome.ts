import type { ChromeApi, ChromePort, ChromeTab, ChromeTabGroup, ChromeWindow } from './chrome-types.js'

export interface FakeChrome extends ChromeApi {
  state: { tabs: ChromeTab[]; groups: ChromeTabGroup[]; incognitoAllowed: boolean; nextId: number }
  port: FakePort
  connectCalls: string[]
}

export interface FakePort extends ChromePort {
  posted: unknown[]
  deliver(message: unknown): void
  hangUp(): void
}

function makePort(): FakePort {
  const messageListeners: ((m: unknown) => void)[] = []
  const disconnectListeners: (() => void)[] = []
  const posted: unknown[] = []
  return {
    posted,
    postMessage: (m) => void posted.push(m),
    disconnect: () => {},
    onMessage: { addListener: (l) => void messageListeners.push(l) },
    onDisconnect: { addListener: (l) => void disconnectListeners.push(l) },
    deliver: (m) => messageListeners.forEach((l) => l(m)),
    hangUp: () => disconnectListeners.forEach((l) => l()),
  }
}

export function seedTab(id: number, url: string, over: Partial<ChromeTab> = {}): ChromeTab {
  return { id, windowId: 1, index: id, title: `title ${id}`, url, pinned: false, active: false, groupId: -1, incognito: false, ...over }
}

/** An in-memory browser. No real chrome.* API and no profile is involved. */
export function createFakeChrome(tabs: ChromeTab[] = [], incognitoAllowed = true): FakeChrome {
  const state = { tabs: [...tabs], groups: [] as ChromeTabGroup[], incognitoAllowed, nextId: 100 }
  const port = makePort()
  const connectCalls: string[] = []
  const find = (id: number): ChromeTab => {
    const tab = state.tabs.find((t) => t.id === id)
    if (!tab) throw new Error('No tab with id')
    return tab
  }
  const prune = () => {
    state.groups = state.groups.filter((g) => state.tabs.some((t) => t.groupId === g.id))
  }
  const fake: FakeChrome = {
    state,
    port,
    connectCalls,
    tabs: {
      async query(info) {
        return state.tabs.filter((t) => info.windowId === undefined || t.windowId === info.windowId).map((t) => ({ ...t }))
      },
      async get(id) {
        return { ...find(id) }
      },
      async create(props) {
        const tab = seedTab(state.nextId++, String(props.url), {
          windowId: typeof props.windowId === 'number' ? props.windowId : 1,
          index: typeof props.index === 'number' ? props.index : state.tabs.length,
          pinned: props.pinned === true,
          active: props.active !== false,
        })
        state.tabs.push(tab)
        return { ...tab }
      },
      async remove(ids) {
        const list = Array.isArray(ids) ? ids : [ids]
        list.forEach(find)
        state.tabs = state.tabs.filter((t) => !list.includes(t.id!))
        prune()
      },
      async update(id, props) {
        const tab = find(id)
        if (typeof props.pinned === 'boolean') tab.pinned = props.pinned
        if (typeof props.active === 'boolean') tab.active = props.active
        return { ...tab }
      },
      async group(options) {
        const list = Array.isArray(options.tabIds) ? options.tabIds : [options.tabIds]
        let gid = options.groupId
        if (gid === undefined) {
          gid = state.nextId++
          state.groups.push({ id: gid, windowId: 1, color: 'grey', collapsed: false })
        }
        for (const id of list) find(id).groupId = gid
        prune()
        return gid
      },
      async ungroup(ids) {
        for (const id of Array.isArray(ids) ? ids : [ids]) find(id).groupId = -1
        prune()
      },
    },
    tabGroups: {
      async get(id) {
        const g = state.groups.find((x) => x.id === id)
        if (!g) throw new Error('No group with id')
        return { ...g }
      },
      async query() {
        return state.groups.map((g) => ({ ...g }))
      },
      async update(id, props) {
        const g = state.groups.find((x) => x.id === id)
        if (!g) throw new Error('No group with id')
        if (typeof props.title === 'string') g.title = props.title
        if (typeof props.color === 'string') g.color = props.color
        if (typeof props.collapsed === 'boolean') g.collapsed = props.collapsed
        return { ...g }
      },
    },
    windows: {
      async create(info) {
        const win: ChromeWindow = { id: state.nextId++, incognito: info.incognito === true }
        const tab = seedTab(state.nextId++, typeof info.url === 'string' ? info.url : 'about:blank', { windowId: win.id!, incognito: win.incognito })
        state.tabs.push(tab)
        win.tabs = [{ ...tab }]
        return win
      },
      async update(id) {
        return { id, incognito: false }
      },
    },
    extension: { isAllowedIncognitoAccess: async () => state.incognitoAllowed },
    runtime: {
      connectNative(name) {
        connectCalls.push(name)
        return port
      },
      getURL: (p) => `chrome-extension://fake/${p}`,
    },
  }
  return fake
}
