import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createFakeChrome, seedTab } from './fake-chrome.js'
import { ExtError, METHODS, createHandler } from './handler.js'
import { connectBridge } from './native.js'

const SECRET = 'a'.repeat(64)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')) as Record<string, unknown>

describe('extension manifest', () => {
  it('is MV3 with only tabs, tabGroups and nativeMessaging, and no host permissions', () => {
    expect(manifest.manifest_version).toBe(3)
    expect(manifest.permissions).toEqual(['tabs', 'tabGroups', 'nativeMessaging'])
    expect(manifest.optional_permissions).toEqual(['sessions'])
    expect(manifest.host_permissions).toBeUndefined()
    expect(manifest.optional_host_permissions).toBeUndefined()
    expect(manifest.content_scripts).toBeUndefined()
    expect(JSON.stringify(manifest)).not.toContain('<all_urls>')
    expect((manifest.background as { service_worker: string }).service_worker).toBe('dist/service-worker.js')
  })
})

describe('extension handler (fake chrome)', () => {
  it('lists tabs and groups', async () => {
    const chrome = createFakeChrome([seedTab(1, 'https://a.example/'), seedTab(2, 'https://b.example/')])
    const out = (await createHandler(chrome)('tabs.list', {})) as { tabs: unknown[] }
    expect(out.tabs).toHaveLength(2)
  })

  it('rejects non-http urls and unknown methods', async () => {
    const handler = createHandler(createFakeChrome())
    await expect(handler('tabs.open', { url: 'file:///etc/passwd' })).rejects.toBeInstanceOf(ExtError)
    await expect(handler('tabs.open', { url: 'javascript:alert(1)' })).rejects.toBeInstanceOf(ExtError)
    await expect(handler('tabs.eval', {})).rejects.toBeInstanceOf(ExtError)
    await expect(handler('constructor', {})).rejects.toBeInstanceOf(ExtError)
    expect(METHODS).not.toContain('tabs.executeScript')
  })

  it('refuses incognito when the extension is not allowed there and says how to enable it', async () => {
    const handler = createHandler(createFakeChrome([], false))
    await expect(handler('windows.incognito', {})).rejects.toThrow(/Allow in Incognito/)
  })
})

describe('extension native session', () => {
  it('says hello with the secret, answers a request, and drops a wrong secret without a reply', async () => {
    const chrome = createFakeChrome([seedTab(1, 'https://a.example/')])
    const conn = connectBridge(chrome, SECRET, createHandler(chrome))
    expect(chrome.connectCalls).toEqual(['com.omnis.bridge'])
    expect(chrome.port.posted[0]).toEqual({ type: 'hello', secret: SECRET })
    chrome.port.deliver({ id: 'r1', secret: 'b'.repeat(64), method: 'tabs.list' })
    chrome.port.deliver({ id: 'r2', method: 'tabs.list' })
    chrome.port.deliver('junk')
    await Promise.resolve()
    expect(conn.dropped()).toBe(3)
    expect(chrome.port.posted).toHaveLength(1)
    chrome.port.deliver({ id: 'r3', secret: SECRET, method: 'tabs.list', params: {} })
    await new Promise((r) => setTimeout(r, 0))
    expect(chrome.port.posted[1]).toMatchObject({ id: 'r3', secret: SECRET, ok: true })
  })

  it('maps handler failures to coded replies without leaking details', async () => {
    const chrome = createFakeChrome()
    connectBridge(chrome, SECRET, createHandler(chrome))
    chrome.port.deliver({ id: 'x', secret: SECRET, method: 'tabs.focus', params: { tabId: 9 } })
    await new Promise((r) => setTimeout(r, 0))
    expect(chrome.port.posted[1]).toMatchObject({ id: 'x', ok: false, error: { code: 'E_DENIED' } })
  })
})
