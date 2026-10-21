/**
 * The few chrome.* members this extension uses. Declared here so the build
 * needs no @types/chrome; the handler takes the object as a parameter, which
 * is also how tests fake the browser.
 */
export interface ChromeTab {
  id?: number
  windowId: number
  index: number
  title?: string
  url?: string
  pinned: boolean
  active: boolean
  groupId: number
  incognito: boolean
}

export interface ChromeTabGroup {
  id: number
  windowId: number
  title?: string
  color: string
  collapsed: boolean
}

export interface ChromeWindow {
  id?: number
  incognito: boolean
  tabs?: ChromeTab[]
}

export interface ChromePort {
  postMessage(message: unknown): void
  disconnect(): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
}

export interface ChromeApi {
  tabs: {
    query(info: Record<string, unknown>): Promise<ChromeTab[]>
    get(tabId: number): Promise<ChromeTab>
    create(props: Record<string, unknown>): Promise<ChromeTab>
    remove(tabIds: number | number[]): Promise<void>
    update(tabId: number, props: Record<string, unknown>): Promise<ChromeTab | undefined>
    group(options: { tabIds: number | number[]; groupId?: number }): Promise<number>
    ungroup(tabIds: number | number[]): Promise<void>
  }
  tabGroups: {
    get(groupId: number): Promise<ChromeTabGroup>
    query(info: Record<string, unknown>): Promise<ChromeTabGroup[]>
    update(groupId: number, props: Record<string, unknown>): Promise<ChromeTabGroup | undefined>
  }
  windows: {
    create(info: Record<string, unknown>): Promise<ChromeWindow>
    update(windowId: number, info: Record<string, unknown>): Promise<ChromeWindow>
  }
  extension: { isAllowedIncognitoAccess(): Promise<boolean> }
  /** Present only when the optional "sessions" permission was granted. */
  sessions?: { restore(sessionId?: string): Promise<unknown> }
  runtime: {
    connectNative(name: string): ChromePort
    getURL(path: string): string
  }
}
