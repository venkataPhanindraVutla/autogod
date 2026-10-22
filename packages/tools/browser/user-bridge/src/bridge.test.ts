import net from 'node:net'
import { mkdtemp, readFile, stat, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { evaluateGraph } from '../../../../harness/src/policy/index.js'
import { attachToolServer } from '../../../../shared/src/index.js'
import { createFakeChrome, seedTab, type FakeChrome } from '../../../../../apps/browser-extension/src/fake-chrome.js'
import { createHandler } from '../../../../../apps/browser-extension/src/handler.js'
import { connectBridge } from '../../../../../apps/browser-extension/src/native.js'
import { FrameDecoder, FrameError, MAX_FRAME_BYTES, encodeFrame } from './framing.js'
import { HOST_NAME, hostManifest, hostManifestDir, installBridge } from './install.js'
import { BridgeUnavailable, INSTALL_HELP, NativeHostLink, type BridgeLink } from './link.js'
import { SocketLink, serveRelay } from './relay.js'
import { createUserBridgeTools, tabCloseManyCapability, tabOpenCapability, incognitoOpenCapability, type UserBridgeTools } from './tools.js'

const SECRET = 'f'.repeat(64)
const EXT_ID = 'a'.repeat(32)
const TOKEN = 'b'.repeat(64)
const cleanups: (() => void)[] = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

/** Wires the real extension code, over real framing, to a NativeHostLink through in-memory pipes. */
function rig(chrome: FakeChrome, secret = SECRET) {
  const toHost = new PassThrough() // extension -> host stdin
  const fromHost = new PassThrough() // host stdout -> extension
  const link = new NativeHostLink({ input: toHost, output: fromHost, secret, defaultTimeoutMs: 500 })
  const conn = connectBridge(chrome, SECRET, createHandler(chrome))
  // Browser side of the pipe: relays port messages as frames both ways.
  const post = chrome.port.postMessage.bind(chrome.port)
  chrome.port.postMessage = (m) => {
    post(m)
    toHost.write(encodeFrame(m))
  }
  const decoder = new FrameDecoder()
  fromHost.on('data', (c: Buffer) => decoder.push(c).forEach((m) => chrome.port.deliver(m)))
  chrome.port.postMessage({ type: 'hello', secret: SECRET })
  cleanups.push(() => link.close())
  return { link, conn, toHost, fromHost }
}

function tools(chrome: FakeChrome, secret = SECRET): UserBridgeTools {
  return createUserBridgeTools({ link: rig(chrome, secret).link })
}

const by = (t: UserBridgeTools, id: string) => t.tools.find((x) => x.id === id)!
const live = { dryRun: false, idempotencyKey: 'k', signal: undefined }
const dry = { dryRun: true, idempotencyKey: undefined, signal: undefined }
const seeded = () => createFakeChrome([seedTab(1, 'https://a.example/'), seedTab(2, 'https://b.example/'), seedTab(3, 'https://c.example/', { pinned: true })])

describe('Native messaging framing round-trips and rejects >1 MB and bad secret', () => {
  it('round-trips frames split across chunks', () => {
    const decoder = new FrameDecoder()
    const frame = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ b: 'é' })])
    expect([...decoder.push(frame.subarray(0, 3)), ...decoder.push(frame.subarray(3, 9)), ...decoder.push(frame.subarray(9))]).toEqual([{ a: 1 }, { b: 'é' }])
  })

  it('rejects an oversized frame on encode and on decode', () => {
    expect(() => encodeFrame({ x: 'a'.repeat(MAX_FRAME_BYTES) })).toThrow(FrameError)
    const header = Buffer.alloc(4)
    header.writeUInt32LE(MAX_FRAME_BYTES + 1)
    expect(() => new FrameDecoder().push(header)).toThrow(FrameError)
    expect(() => new FrameDecoder().push(Buffer.concat([Buffer.from([3, 0, 0, 0]), Buffer.from('{x}')]))).toThrow(FrameError)
  })

  it('drops messages with a wrong or missing secret and never answers them', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const link = new NativeHostLink({ input, output, secret: SECRET, defaultTimeoutMs: 50 })
    cleanups.push(() => link.close())
    input.write(encodeFrame({ type: 'hello', secret: 'x'.repeat(64) }))
    input.write(encodeFrame({ id: 'q', method: 'tabs.list' }))
    await new Promise((r) => setTimeout(r, 10))
    expect(link.dropped()).toBe(2)
    await expect(link.request('tabs.list', {})).rejects.toBeInstanceOf(BridgeUnavailable)
    input.write(encodeFrame({ type: 'hello', secret: SECRET }))
    await new Promise((r) => setTimeout(r, 10))
    const pending = link.request('tabs.list', {})
    input.write(encodeFrame({ id: 'not-ours', secret: 'y'.repeat(64), ok: true }))
    await expect(pending).rejects.toThrow(/did not answer/)
    expect(link.dropped()).toBe(3)
  })

  it('an oversized inbound frame closes the link', async () => {
    const input = new PassThrough()
    const link = new NativeHostLink({ input, output: new PassThrough(), secret: SECRET })
    const header = Buffer.alloc(4)
    header.writeUInt32LE(MAX_FRAME_BYTES + 1)
    input.write(header)
    await new Promise((r) => setTimeout(r, 10))
    expect(link.isConnected()).toBe(false)
  })
})

describe('Each capability against the fake extension, including undo for close, pin and group', () => {
  it('list returns tabs tagged untrusted web_page', async () => {
    const t = tools(seeded())
    const res = await by(t, 'browser.tab.list').run({}, live)
    expect(res.ok).toBe(true)
    expect(ToolResultSchema.parse(res).untrusted).toEqual({ source: 'web_page' })
    expect((res.after as { tabs: unknown[] }).tabs).toHaveLength(3)
  })

  it('open dry-run applies nothing; live opens and undo closes it', async () => {
    const chrome = seeded()
    const t = tools(chrome)
    const open = by(t, 'browser.tab.open')
    const preview = await open.run({ url: 'https://new.example/' }, dry)
    expect(preview.dry_run).toBe(true)
    expect(chrome.state.tabs).toHaveLength(3)
    const res = await open.run({ url: 'https://new.example/' }, live)
    expect(chrome.state.tabs).toHaveLength(4)
    await t.undo(res.undo_handle!)
    expect(chrome.state.tabs).toHaveLength(3)
  })

  it('close removes tabs and undo reopens them with url and pin state', async () => {
    const chrome = seeded()
    const t = tools(chrome)
    const res = await by(t, 'browser.tab.close').run({ tab_ids: [2, 3] }, live)
    expect(res.ok).toBe(true)
    expect(chrome.state.tabs.map((x) => x.id)).toEqual([1])
    const undone = await t.undo(res.undo_handle!)
    expect(undone.ok).toBe(true)
    const urls = chrome.state.tabs.map((x) => x.url).sort()
    expect(urls).toEqual(['https://a.example/', 'https://b.example/', 'https://c.example/'])
    expect(chrome.state.tabs.find((x) => x.url === 'https://c.example/')!.pinned).toBe(true)
    expect((await t.undo(res.undo_handle!)).error?.code).toBe('E_UNSUPPORTED')
  })

  it('focus activates a tab', async () => {
    const chrome = seeded()
    const res = await by(tools(chrome), 'browser.tab.focus').run({ tab_id: 2 }, live)
    expect(res.ok).toBe(true)
    expect(chrome.state.tabs.find((x) => x.id === 2)!.active).toBe(true)
  })

  it('pin pins and undo restores the previous pin state', async () => {
    const chrome = seeded()
    const t = tools(chrome)
    const res = await by(t, 'browser.tab.pin').run({ tab_id: 1 }, live)
    expect(chrome.state.tabs[0]!.pinned).toBe(true)
    await t.undo(res.undo_handle!)
    expect(chrome.state.tabs[0]!.pinned).toBe(false)
  })

  it('group creates, renames, recolours and collapses; undo restores the previous grouping', async () => {
    const chrome = seeded()
    const t = tools(chrome)
    const group = by(t, 'browser.tab.group')
    const created = await group.run({ action: 'create', tab_ids: [1, 2], title: 'Work', color: 'blue', collapsed: true }, live)
    expect(created.ok).toBe(true)
    expect(chrome.state.groups).toMatchObject([{ title: 'Work', color: 'blue', collapsed: true }])
    const gid = chrome.state.groups[0]!.id
    const added = await group.run({ action: 'add', tab_ids: [3], group_id: gid }, live)
    expect(chrome.state.tabs.find((x) => x.id === 3)!.groupId).toBe(gid)
    await t.undo(added.undo_handle!)
    expect(chrome.state.tabs.find((x) => x.id === 3)!.groupId).toBe(-1)
    const renamed = await group.run({ action: 'update', group_id: gid, title: 'Play', color: 'red', collapsed: false }, live)
    expect(chrome.state.groups[0]).toMatchObject({ title: 'Play', color: 'red', collapsed: false })
    await t.undo(renamed.undo_handle!)
    expect(chrome.state.groups[0]).toMatchObject({ title: 'Work', color: 'blue', collapsed: true })
    await t.undo(created.undo_handle!)
    expect(chrome.state.tabs.every((x) => x.groupId === -1)).toBe(true)
    const ungroupBefore = await group.run({ action: 'create', tab_ids: [1], title: 'x' }, live)
    const ungrouped = await group.run({ action: 'ungroup', tab_ids: [1] }, live)
    await t.undo(ungrouped.undo_handle!)
    expect(chrome.state.tabs[0]!.groupId).not.toBe(-1)
    expect(ungroupBefore.ok).toBe(true)
  })

  it('incognito_open opens an incognito window; denies with how to enable when not allowed', async () => {
    const chrome = seeded()
    const res = await by(tools(chrome), 'browser.session.incognito_open').run({ url: 'https://a.example/' }, live)
    expect(res.ok).toBe(true)
    expect(chrome.state.tabs.some((x) => x.incognito)).toBe(true)
    const denied = createFakeChrome([], false)
    const out = await by(tools(denied), 'browser.session.incognito_open').run({}, live)
    expect(out.error?.code).toBe('E_DENIED')
    expect(out.error?.explanation).toMatch(/Allow in Incognito/)
  })

  it('failure paths: missing tab is E_DENIED, bad args and non-http url are E_UNSUPPORTED', async () => {
    const t = tools(seeded())
    expect((await by(t, 'browser.tab.focus').run({ tab_id: 99 }, live)).error?.code).toBe('E_DENIED')
    expect((await by(t, 'browser.tab.pin').run({ tab_id: 99 }, live)).error?.code).toBe('E_DENIED')
    expect((await by(t, 'browser.tab.close').run({ tab_ids: [99] }, live)).error?.code).toBe('E_DENIED')
    expect((await by(t, 'browser.tab.group').run({ action: 'add', tab_ids: [1], group_id: 77 }, live)).error?.code).toBe('E_DENIED')
    expect((await by(t, 'browser.tab.open').run({ url: 'file:///etc/passwd' }, live)).error?.code).toBe('E_UNSUPPORTED')
    expect((await by(t, 'browser.tab.open').run({ url: 'javascript:1' }, live)).error?.code).toBe('E_UNSUPPORTED')
    expect((await by(t, 'browser.tab.group').run({ action: 'create' }, live)).error?.code).toBe('E_UNSUPPORTED')
  })

  it('a host with a different shared secret never connects, so the call is E_UNSUPPORTED', async () => {
    const t = tools(seeded(), 'wrong'.repeat(13))
    const res = await by(t, 'browser.tab.list').run({}, live)
    expect(res.ok).toBe(false)
    expect(res.error?.code).toBe('E_UNSUPPORTED')
  })

  it('every capability declares tier, rung T3, dry_run and idempotency for mutations', () => {
    const t = tools(seeded())
    const tiers = Object.fromEntries(t.tools.map((x) => [x.id, x.tier]))
    expect(tiers).toEqual({
      'browser.tab.list': 0,
      'browser.tab.open': 1,
      'browser.tab.close': 1,
      'browser.tab.close_many': 2,
      'browser.tab.focus': 0,
      'browser.tab.pin': 1,
      'browser.tab.group': 1,
      'browser.session.incognito_open': 1,
    })
    for (const x of t.tools) {
      expect(x.rungs).toEqual(['T3'])
      if (x.tier >= 1) expect(x.dry_run).toBe(true)
    }
  })
})

describe('Payment URL raises tier 3; bulk close >10 is tier 2 with preview', () => {
  it('payment url on open and incognito_open is raised to tier 3 by the policy engine', () => {
    for (const cap of [tabOpenCapability, incognitoOpenCapability]) {
      const pass = evaluateGraph([{ id: 'n1', capability: cap, args: { url: 'https://shop.example.com/checkout' } }])
      expect(pass.decisions[0]!.tier).toBe(3)
      const calm = evaluateGraph([{ id: 'n1', capability: cap, args: { url: 'https://example.com/about' } }])
      expect(calm.decisions[0]!.tier).toBe(1)
    }
  })

  it('closing 11 tabs needs close_many (tier 2) and its preview lists every tab; close refuses more than 10', async () => {
    const chrome = createFakeChrome(Array.from({ length: 12 }, (_, i) => seedTab(i + 1, `https://t${i + 1}.example/`)))
    const t = tools(chrome)
    expect(tabCloseManyCapability.tier).toBe(2)
    const ids = Array.from({ length: 11 }, (_, i) => i + 1)
    expect((await by(t, 'browser.tab.close').run({ tab_ids: ids }, live)).error?.code).toBe('E_UNSUPPORTED')
    expect((await by(t, 'browser.tab.close_many').run({ tab_ids: ids.slice(0, 5) }, live)).error?.code).toBe('E_UNSUPPORTED')
    const preview = await by(t, 'browser.tab.close_many').run({ tab_ids: ids }, dry)
    expect(preview.dry_run).toBe(true)
    expect((preview.after as { would_close: { url: string }[] }).would_close.map((x) => x.url)).toHaveLength(11)
    expect(chrome.state.tabs).toHaveLength(12)
    const done = await by(t, 'browser.tab.close_many').run({ tab_ids: ids }, live)
    expect(chrome.state.tabs).toHaveLength(1)
    await t.undo(done.undo_handle!)
    expect(chrome.state.tabs).toHaveLength(12)
    expect(evaluateGraph([{ id: 'n', capability: tabCloseManyCapability, args: { tab_ids: ids } }], { tier2Mode: 'ask' }).confirmations).toHaveLength(1)
  })
})

describe('Extension missing returns E_UNSUPPORTED with install instructions', () => {
  it('every capability answers E_UNSUPPORTED with the install step and no fallback', async () => {
    const dead: BridgeLink = { request: () => Promise.reject(new BridgeUnavailable()) }
    const t = createUserBridgeTools({ link: dead })
    const args: Record<string, unknown> = {
      'browser.tab.list': {},
      'browser.tab.open': { url: 'https://a.example/' },
      'browser.tab.close': { tab_ids: [1] },
      'browser.tab.close_many': { tab_ids: Array.from({ length: 11 }, (_, i) => i) },
      'browser.tab.focus': { tab_id: 1 },
      'browser.tab.pin': { tab_id: 1 },
      'browser.tab.group': { action: 'ungroup', tab_ids: [1] },
      'browser.session.incognito_open': {},
    }
    for (const tool of t.tools) {
      const res = await tool.run(args[tool.id], live)
      expect(res.error?.code, tool.id).toBe('E_UNSUPPORTED')
      expect(res.error?.explanation, tool.id).toBe(INSTALL_HELP)
    }
    expect(INSTALL_HELP).toMatch(/install/i)
  })

  it('an unreachable relay socket (host not registered) is E_UNSUPPORTED', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'omnis-bridge-'))
    const t = createUserBridgeTools({ link: new SocketLink(path.join(dir, 'none.sock'), TOKEN) })
    expect((await by(t, 'browser.tab.list').run({}, live)).error?.code).toBe('E_UNSUPPORTED')
  })
})

describe('Host manifest install writes only to the given directories', () => {
  it('writes Chrome and Edge manifests pinned to the extension id and the secret only as a reference', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'omnis-home-'))
    const extDir = await mkdtemp(path.join(tmpdir(), 'omnis-ext-'))
    const stored: Record<string, string> = {}
    const result = await installBridge({
      homeDir: home,
      platform: 'darwin',
      browsers: ['chrome', 'edge'],
      hostPath: '/opt/omnis/bridge-host',
      extensionId: EXT_ID,
      extensionDir: extDir,
      storeSecret: async (name, value) => void (stored[name] = value),
    })
    expect(result.secretRef).toBe('{{cred:omnis-bridge}}')
    expect(JSON.stringify(result)).not.toContain(stored['omnis-bridge']!)
    expect(result.manifests).toEqual([
      path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts', `${HOST_NAME}.json`),
      path.join(home, 'Library/Application Support/Microsoft Edge/NativeMessagingHosts', `${HOST_NAME}.json`),
    ])
    for (const file of result.manifests) {
      const body = JSON.parse(await readFile(file, 'utf8'))
      expect(body).toEqual({ name: 'com.omnis.bridge', description: 'Omnis browser bridge', path: '/opt/omnis/bridge-host', type: 'stdio', allowed_origins: [`chrome-extension://${EXT_ID}/`] })
      expect(JSON.stringify(body)).not.toContain(stored['omnis-bridge']!)
    }
    expect(stored['omnis-bridge']).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.parse(await readFile(result.extensionConfig, 'utf8'))).toEqual({ secret: stored['omnis-bridge'] })
    expect((await stat(result.extensionConfig)).mode & 0o777).toBe(0o600)
    expect(await readdir(home)).toEqual(['Library'])
  })

  it('on Linux writes manifests for all four browsers', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'omnis-home-'))
    const extDir = await mkdtemp(path.join(tmpdir(), 'omnis-ext-'))
    const result = await installBridge({
      homeDir: home,
      platform: 'linux',
      browsers: ['chrome', 'edge', 'chromium', 'brave'],
      hostPath: '/opt/omnis/bridge-host',
      extensionId: EXT_ID,
      extensionDir: extDir,
      storeSecret: async () => undefined,
    })
    expect(result.manifests.map((file) => path.relative(home, path.dirname(file)))).toEqual([
      '.config/google-chrome/NativeMessagingHosts',
      '.config/microsoft-edge/NativeMessagingHosts',
      '.config/chromium/NativeMessagingHosts',
      '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts',
    ])
    for (const file of result.manifests) expect(JSON.parse(await readFile(file, 'utf8')).name).toBe(HOST_NAME)
  })

  it('knows the Linux directories, rejects a bad extension id, and reports Windows as unsupported', () => {
    expect(hostManifestDir('chrome', 'linux', '/h')).toBe('/h/.config/google-chrome/NativeMessagingHosts')
    expect(hostManifestDir('edge', 'linux', '/h')).toBe('/h/.config/microsoft-edge/NativeMessagingHosts')
    expect(hostManifestDir('chromium', 'linux', '/h')).toBe('/h/.config/chromium/NativeMessagingHosts')
    expect(hostManifestDir('brave', 'linux', '/h')).toBe('/h/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts')
    expect(() => hostManifestDir('brave', 'darwin', '/h')).toThrow(/Linux only/)
    expect(() => hostManifest({ hostPath: '/x', extensionId: '*' })).toThrow()
    expect(() => hostManifestDir('chrome', 'win32', 'C:\\h')).toThrow(/E_UNSUPPORTED/)
  })
})

describe('MCP entry and relay', () => {
  it('serves the tools over the kit stdio server and relays through a local socket', async () => {
    const chrome = seeded()
    const { link } = rig(chrome)
    const dir = await mkdtemp(path.join(tmpdir(), 'omnis-relay-'))
    const socketPath = path.join(dir, 'b.sock')
    const server = await serveRelay({ socketPath, link, token: TOKEN })
    cleanups.push(() => server.close())
    const input = new PassThrough()
    const output = new PassThrough()
    const attached = attachToolServer({ tools: createUserBridgeTools({ link: new SocketLink(socketPath, TOKEN) }).tools, input, output })
    cleanups.push(() => attached.close())
    const lines: Record<string, any>[] = []
    output.setEncoding('utf8')
    output.on('data', (c: string) => c.split('\n').filter(Boolean).forEach((l) => lines.push(JSON.parse(l))))
    const send = (m: unknown) => input.write(`${JSON.stringify(m)}\n`)
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser.tab.list', arguments: {} } })
    await new Promise((r) => setTimeout(r, 300))
    expect(lines.find((l) => l.id === 2)!.result.tools).toHaveLength(8)
    expect(lines.find((l) => l.id === 3)!.result.structuredContent.ok).toBe(true)
  })
})

describe('relay ipc.hello token (ADR-0010 §3)', () => {
  const probe = (socketPath: string, payload: string): Promise<string> =>
    new Promise((resolve) => {
      const socket = net.connect({ path: socketPath })
      let received = ''
      socket.setEncoding('utf8')
      socket.on('connect', () => socket.write(payload))
      socket.on('data', (chunk: string) => (received += chunk))
      socket.on('close', () => resolve(received))
      socket.on('error', () => resolve(received))
      setTimeout(() => socket.destroy(), 400)
    })
  const hello = (token: string) => `${JSON.stringify({ jsonrpc: '2.0', method: 'ipc.hello', params: { token } })}\n`
  const request = `${JSON.stringify({ id: 1, method: 'browser.tab.list', params: {} })}\n`

  async function relay() {
    const { link } = rig(seeded())
    const dir = await mkdtemp(path.join(tmpdir(), 'omnis-relay-'))
    const socketPath = path.join(dir, 'b.sock')
    const server = await serveRelay({ socketPath, link, token: TOKEN })
    cleanups.push(() => server.close())
    return socketPath
  }

  it('answers after a correct hello', async () => {
    const socketPath = await relay()
    const reply = await probe(socketPath, hello(TOKEN) + request)
    expect(JSON.parse(reply.split('\n')[0]!)).toMatchObject({ id: 1 })
  })

  it('closes without a reply when the hello is missing, wrong or late', async () => {
    const socketPath = await relay()
    expect(await probe(socketPath, request)).toBe('')
    expect(await probe(socketPath, hello('x'.repeat(TOKEN.length)) + request)).toBe('')
    expect(await probe(socketPath, hello('') + request)).toBe('')
    expect(await probe(socketPath, '{"jsonrpc":"2.0","method":"ipc.hello"}\n' + request)).toBe('')
    expect(await probe(socketPath, 'not json\n' + request)).toBe('')
  })

  it('the token never appears in an answer or a failure', async () => {
    const socketPath = await relay()
    const reply = await probe(socketPath, hello(TOKEN) + request)
    expect(reply).not.toContain(TOKEN)
  })
})

describe('traceability (T-023b)', () => {
  it('UC-WEB-001 and UC-WEB-003 rows list the real capability ids and are Built', async () => {
    const text = await readFile(path.join(import.meta.dirname, '../../../../../docs/traceability.md'), 'utf8')
    const rows = new Map(text.split('\n').filter((l) => l.startsWith('| UC-WEB-00')).map((l) => [l.split('|')[1]!.trim(), l.split('|').map((c) => c.trim())]))
    const real = new Set(tools(seeded()).tools.map((x) => x.id))
    const ids = (uc: string) => rows.get(uc)![3]!.split(',').map((id) => id.trim())
    expect(ids('UC-WEB-001').sort()).toEqual(['browser.tab.close', 'browser.tab.close_many', 'browser.tab.focus', 'browser.tab.group', 'browser.tab.list', 'browser.tab.open', 'browser.tab.pin'])
    expect(ids('UC-WEB-003')).toEqual(['browser.session.incognito_open'])
    for (const id of [...ids('UC-WEB-001'), ...ids('UC-WEB-003')]) expect(real.has(id), id).toBe(true)
    expect(rows.get('UC-WEB-001')![8]).toMatch(/^Built/)
    expect(rows.get('UC-WEB-003')![8]).toMatch(/^Built/)
  })
})
