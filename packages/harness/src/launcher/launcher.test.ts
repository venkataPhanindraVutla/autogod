import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, mkdirSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { Logger } from '@omnis/shared'
import type { ModelGateway } from '../gateway/index.js'
import { createMemoryVectorStore, createToolRetriever } from '../retriever/index.js'
import { writeFakeScripts } from './fake-server.js'
import { LauncherError } from './errors.js'
import { createLauncherInvoker, withAvailability } from './availability.js'
import { buildChildEnv, startLauncher, type Launcher } from './launcher.js'
import { parseManifest, ToolServerSchema, type ToolServerManifest } from './manifest.js'
import { ensureRuntimeDir, watchdogArgs } from './runtime-dir.js'

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const scripts = writeFakeScripts()
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.()
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-launcher-test-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Deterministic bag-of-words embedding: no model, no network. */
function fakeGateway(): ModelGateway {
  return {
    resolve: () => 'alias-embed',
    spentTokens: () => 0,
    async embed(text, options) {
      return ((await this.complete('embed', { input: text }, options)).output as { embedding: number[] }).embedding
    },
    async embedMany(texts, options) {
      return Promise.all(texts.map((text) => this.embed(text, options)))
    },
    async complete(_alias, input) {
      const text = z.object({ input: z.string() }).parse(input).input
      const vector = new Array<number>(64).fill(0)
      for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
        let hash = 0
        for (const ch of word) hash = (hash * 31 + ch.charCodeAt(0)) % 64
        vector[hash] = (vector[hash] ?? 0) + 1
      }
      return { alias: 'embed', model: 'alias-embed', output: { embedding: vector }, usage: { inputTokens: 1, outputTokens: 0 }, store: false }
    },
  }
}

function retriever() {
  return createToolRetriever({ gateway: fakeGateway(), store: createMemoryVectorStore() })
}

function fakeServer(id: string, caps: string[], extra: Record<string, string> = {}, enabled = true) {
  return {
    id,
    command: process.execPath,
    args: [scripts.server],
    enabled,
    env: { FAKE_CAPS: JSON.stringify(caps), ...extra },
  }
}

function manifestOf(servers: unknown[], watchdog?: unknown): ToolServerManifest {
  return parseManifest({ version: 1, servers, ...(watchdog ? { watchdog } : {}) })
}

async function launch(
  manifest: ToolServerManifest,
  extra: Partial<Parameters<typeof startLauncher>[0]> = {},
): Promise<{ launcher: Launcher; index: ReturnType<typeof retriever> }> {
  const index = retriever()
  const launcher = await startLauncher({
    manifest,
    manifestDir: scripts.dir,
    index,
    runtime: ensureRuntimeDir({ baseDir: tempDir() }),
    resolvePgid: async () => 4242,
    processPid: 4242,
    backoff: { baseMs: 20, maxMs: 200 },
    ...extra,
  })
  cleanups.push(() => launcher.stop())
  return { launcher, index }
}

async function until(check: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function lines(file: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

describe('manifest', () => {
  it('accepts a valid manifest and applies defaults', () => {
    const manifest = manifestOf([{ id: 'a', command: 'node', enabled: true }])
    expect(manifest.servers[0]).toMatchObject({ args: [], requiredEnv: [], optionalEnv: [], env: {}, grantedRoots: [] })
  })

  it('rejects duplicate server ids, reserved env names, relative roots and missing commands', () => {
    const bad = (server: object) => () => manifestOf([{ command: 'node', enabled: true, id: 'a', ...server }])
    expect(() => manifestOf([{ id: 'a', command: 'x', enabled: true }, { id: 'a', command: 'y', enabled: true }])).toThrow(/duplicate server id a/)
    expect(bad({ env: { OMNIS_INPUT_LOCK_PATH: '/x' } })).toThrow(/set by the launcher/)
    expect(bad({ grantedRoots: ['relative/dir'] })).toThrow(/absolute/)
    expect(bad({ command: '' })).toThrow(LauncherError)
    expect(() => parseManifest({ version: 2, servers: [] })).toThrow(LauncherError)
  })

  it('the committed config/tool-servers.json is valid', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    expect(manifest.servers.map((server) => server.id)).toEqual(
      expect.arrayContaining(['native-os', 'files-media', 'dev-infra', 'browser', 'comms', 'docs', 'gui-automation']),
    )
  })
})

describe('runtime directory', () => {
  it('creates a mode 0700 directory and derives lock and heartbeat paths inside it', () => {
    const base = tempDir()
    const runtime = ensureRuntimeDir({ baseDir: base })
    expect(runtime.dir).toBe(path.join(base, 'omnis'))
    expect(statSync(runtime.dir).mode & 0o777).toBe(0o700)
    expect(path.dirname(runtime.lockPath)).toBe(runtime.dir)
    expect(path.dirname(runtime.heartbeatPath)).toBe(runtime.dir)
  })

  it('tightens a directory we own that is group or world accessible', () => {
    const base = tempDir()
    mkdirSync(path.join(base, 'omnis'))
    chmodSync(path.join(base, 'omnis'), 0o777)
    ensureRuntimeDir({ baseDir: base })
    expect(statSync(path.join(base, 'omnis')).mode & 0o777).toBe(0o700)
  })

  it('refuses a symlink and a directory owned by another user', () => {
    const base = tempDir()
    const elsewhere = tempDir()
    symlinkSync(elsewhere, path.join(base, 'omnis'))
    expect(() => ensureRuntimeDir({ baseDir: base })).toThrow(/not a plain directory/)

    const other = tempDir()
    const uid = process.getuid?.() ?? 0
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(uid + 1)
    try {
      expect(() => ensureRuntimeDir({ baseDir: other })).toThrow(/owned by another user/)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('T-026 E_INDEX cause', () => {
  it('the start error carries the underlying code and its short message', async () => {
    const index = retriever()
    const failing = Object.assign(index, {
      index: async () => {
        throw Object.assign(new Error('embeddings transport status 401'), { code: 'E_UNSUPPORTED' })
      },
    })
    const manifest = manifestOf([fakeServer('alpha', ['alpha.zebra.wrangle'])])
    await expect(
      startLauncher({
        manifest,
        manifestDir: scripts.dir,
        index: failing,
        runtime: ensureRuntimeDir({ baseDir: tempDir() }),
        resolvePgid: async () => 4242,
        processPid: 4242,
      }),
    ).rejects.toMatchObject({
      code: 'E_INDEX',
      message: 'indexing capabilities failed (E_UNSUPPORTED: embeddings transport status 401)',
    })
  })
})

describe('T-017 acceptance', () => {
  it('Daemon start brings up every enabled server and the retriever can find a capability from each', async () => {
    const log = path.join(tempDir(), 'start.log')
    const disabledLog = path.join(tempDir(), 'disabled.log')
    const stubEntry = path.join(REPO, 'packages/tools/stub/src/server.ts')
    const manifest = manifestOf([
      fakeServer('alpha', ['alpha.zebra.wrangle'], { FAKE_LOG: log }),
      fakeServer('beta', ['beta.quokka.polish'], { FAKE_LOG: log }),
      fakeServer('off', ['off.never.start'], { FAKE_LOG: disabledLog }, false),
      {
        id: 'stub',
        command: process.execPath,
        args: ['--import', path.join(REPO, 'config/ts-register.mjs'), stubEntry],
        enabled: true,
      },
    ])
    const { launcher, index } = await launch(manifest, { requestTimeoutMs: 15_000 })

    expect(launcher.status().map((s) => [s.id, s.state])).toEqual([
      ['alpha', 'up'],
      ['beta', 'up'],
      ['off', 'disabled'],
      ['stub', 'up'],
    ])
    expect(existsSync(disabledLog)).toBe(false)
    // One capability from each server is retrievable (hash embedding: exact word overlap).
    const find = async (query: string) => (await index.searchTools(query, { limit: 1 }))[0]?.id
    expect(await find('Fake capability alpha.zebra.wrangle')).toBe('alpha.zebra.wrangle')
    expect(await find('Fake capability beta.quokka.polish')).toBe('beta.quokka.polish')
    const stubIds = launcher.capabilities().filter((c) => c.server === 'stub').map((c) => c.id)
    expect(stubIds.length).toBeGreaterThan(0)
    expect(await find('Echo a string. Read-only stub.')).toBe('stub.text.echo')
    // A call reaches the real stub over MCP.
    const result = await launcher.callTool('stub.text.echo', { text: 'hi' })
    expect(result.ok).toBe(true)
  }, 30_000)

  it('a tool call outlives the startup timeout, and a cancel or the call ceiling stops it in the server too', async () => {
    const cancels = path.join(tempDir(), 'cancel.log')
    const manifest = manifestOf([fakeServer('slow', ['slow.state.read'], { FAKE_CALL_DELAY_MS: '600', FAKE_CANCEL_LOG: cancels })])
    const { launcher } = await launch(manifest, { requestTimeoutMs: 300, callTimeoutMs: 5_000 })
    // 600 ms is past the 300 ms request timeout; a tool call has its own ceiling.
    expect((await launcher.callTool('slow.state.read', {})).ok).toBe(true)
    const abort = new AbortController()
    const pending = launcher.callTool('slow.state.read', {}, { signal: abort.signal })
    setTimeout(() => abort.abort(), 50)
    expect((await pending).error).toEqual({ code: 'E_TIMEOUT', explanation: 'the call was cancelled' })
    await until(() => lines(cancels).length === 1)
    expect(lines(cancels)[0]).toMatchObject({ reason: 'cancelled' })
    await launcher.stop()

    const tight = await launch(manifestOf([fakeServer('slow2', ['slow2.state.read'], { FAKE_CALL_DELAY_MS: '600', FAKE_CANCEL_LOG: cancels })]), { callTimeoutMs: 100 })
    expect((await tight.launcher.callTool('slow2.state.read', {})).error).toEqual({ code: 'E_TIMEOUT', explanation: 'tool server slow2 did not answer in time' })
    await until(() => lines(cancels).length === 2)
    expect(lines(cancels)[1]).toMatchObject({ reason: 'timed out' })
  }, 30_000)

  it('Duplicate capability id across two servers is refused at start with a clear error', async () => {
    const log = path.join(tempDir(), 'dup.log')
    const manifest = manifestOf([
      fakeServer('first', ['shared.thing.use', 'first.only.use'], { FAKE_LOG: log }),
      fakeServer('second', ['shared.thing.use'], { FAKE_LOG: log }),
    ])
    const error = await launch(manifest).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(LauncherError)
    expect((error as LauncherError).code).toBe('E_DUPLICATE_CAPABILITY')
    expect((error as LauncherError).message).toBe('capability shared.thing.use is offered by both first and second')
    // Nothing is left running.
    for (const entry of lines(log)) {
      await until(() => {
        try {
          process.kill(entry.pid as number, 0)
          return false
        } catch {
          return true
        }
      })
    }
  })

  it('A crashing server restarts with backoff and its capabilities report unavailable meanwhile', async () => {
    const log = path.join(tempDir(), 'crash.log')
    // Launcher-side clock: stamp when the launcher notices a crash and when it begins each
    // restart. The gap is the backoff timer alone, free of child start-up and handshake jitter.
    const downAt: number[] = []
    const restartingAt: number[] = []
    const events: Logger = {
      info: (event) => {
        if (event === 'launcher.server_restarting') restartingAt.push(Date.now())
      },
      error: (event) => {
        if (event === 'launcher.server_down') downAt.push(Date.now())
      },
    }
    const { launcher } = await launch(
      manifestOf([fakeServer('flaky', ['flaky.state.read'], { FAKE_LOG: log, FAKE_CRASH: 'first:3' })]),
      { backoff: { baseMs: 300, maxMs: 5000 }, maxRestartsPerMinute: 10, log: events },
    )
    await until(() => !launcher.isAvailable('flaky.state.read'))
    expect(launcher.capabilities()).toEqual([{ id: 'flaky.state.read', server: 'flaky', available: false }])
    const down = await launcher.callTool('flaky.state.read', {})
    expect(down.ok).toBe(false)
    expect(down.error?.code).toBe('E_UNSUPPORTED')
    await until(() => launcher.isAvailable('flaky.state.read') && lines(log).length === 4, 15_000)
    expect(lines(log)).toHaveLength(4)
    const gaps = restartingAt.slice(0, 3).map((at, i) => at - downAt[i]!)
    expect(gaps).toHaveLength(3)
    // Delays double (300, 600, 1200 ms); spawn jitter is far below the 900 ms difference.
    expect(gaps[2]! - gaps[0]!).toBeGreaterThan(400)
    // A timer never fires meaningfully early, so each gap is at least its configured delay.
    expect(gaps[0]!).toBeGreaterThanOrEqual(290)
    expect(gaps[1]!).toBeGreaterThanOrEqual(590)
    expect(gaps[2]!).toBeGreaterThanOrEqual(1190)
    expect(launcher.status()[0]).toMatchObject({ state: 'up', restarts: 3 })
    expect((await launcher.callTool('flaky.state.read', {})).ok).toBe(true)
  }, 30_000)

  it('never auto-restarts a server more than N times per minute', async () => {
    const log = path.join(tempDir(), 'limit.log')
    const { launcher } = await launch(
      manifestOf([fakeServer('doomed', ['doomed.state.read'], { FAKE_LOG: log, FAKE_CRASH: 'always' })]),
      { maxRestartsPerMinute: 2, backoff: { baseMs: 10, maxMs: 20 } },
    )
    await until(() => launcher.status()[0]?.state === 'failed', 15_000)
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(lines(log)).toHaveLength(3) // the first start plus exactly 2 restarts
    expect(launcher.status()[0]).toMatchObject({ state: 'failed', restarts: 2 })
    expect(launcher.status()[0]?.reason).toMatch(/restart limit of 2 per minute/)
    expect(launcher.isAvailable('doomed.state.read')).toBe(false)
  }, 30_000)

  it('Watchdog and gui-automation receive the same per-user lock path', async () => {
    const dir = tempDir()
    const log = path.join(dir, 'gui.log')
    const watchdogFile = path.join(dir, 'watchdog-args.json')
    vi.stubEnv('FAKE_WATCHDOG_ARGS', watchdogFile)
    cleanups.push(() => vi.unstubAllEnvs())
    const { launcher } = await launch(
      manifestOf(
        [fakeServer('gui', ['gui.fake.press'], { FAKE_LOG: log })],
        { enabled: true, command: process.execPath, args: [scripts.watchdog], timeoutMs: 6000 },
      ),
    )
    await until(() => existsSync(watchdogFile))
    const argv = JSON.parse(readFileSync(watchdogFile, 'utf8')) as string[]
    const flag = (name: string) => argv[argv.indexOf(name) + 1]
    const [child] = lines(log)
    expect(flag('--lock')).toBe(launcher.runtime.lockPath)
    expect(child?.lock).toBe(launcher.runtime.lockPath)
    expect(child?.heartbeat).toBe(flag('--heartbeat'))
    expect(child?.enforce).toBe('1')
    expect(flag('--pgid')).toBe('4242')
    expect(flag('--timeout-ms')).toBe('6000')
    expect(argv).toEqual(watchdogArgs({ pgid: 4242, runtime: launcher.runtime, timeoutMs: 6000 }))
    expect(statSync(launcher.runtime.dir).mode & 0o777).toBe(0o700)
  })
})

describe('external watchdog (T-305)', () => {
  it('OMNIS_WATCHDOG_EXTERNAL=1 skips spawning a watchdog but still writes the heartbeat and passes the lock path', async () => {
    const dir = tempDir()
    const log = path.join(dir, 'gui.log')
    const watchdogFile = path.join(dir, 'watchdog-args.json')
    vi.stubEnv('FAKE_WATCHDOG_ARGS', watchdogFile)
    cleanups.push(() => vi.unstubAllEnvs())
    const { launcher } = await launch(
      manifestOf(
        [fakeServer('gui', ['gui.fake.press'], { FAKE_LOG: log })],
        { enabled: true, command: process.execPath, args: [scripts.watchdog], timeoutMs: 6000 },
      ),
      { env: { ...process.env, OMNIS_WATCHDOG_EXTERNAL: '1' }, heartbeatEveryMs: 20 },
    )
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(existsSync(watchdogFile)).toBe(false)
    expect(Number.isFinite(Number(readFileSync(launcher.runtime.heartbeatPath, 'utf8')))).toBe(true)
    const [child] = lines(log)
    expect(child?.lock).toBe(launcher.runtime.lockPath)
    expect(child?.heartbeat).toBe(launcher.runtime.heartbeatPath)
    expect(launcher.watchdogArgs).toEqual(watchdogArgs({ pgid: 4242, runtime: launcher.runtime, timeoutMs: 6000 }))
  })

  it('without the variable the launcher still spawns its own watchdog', async () => {
    const dir = tempDir()
    const watchdogFile = path.join(dir, 'watchdog-args.json')
    vi.stubEnv('FAKE_WATCHDOG_ARGS', watchdogFile)
    cleanups.push(() => vi.unstubAllEnvs())
    await launch(
      manifestOf([fakeServer('a', ['a.one.use'])], { enabled: true, command: process.execPath, args: [scripts.watchdog], timeoutMs: 6000 }),
      { env: { ...process.env, OMNIS_WATCHDOG_EXTERNAL: '0' } },
    )
    await until(() => existsSync(watchdogFile))
  })
})

describe('launcher behaviour', () => {
  it('writes a parseable heartbeat and removes it on a clean stop', async () => {
    const { launcher } = await launch(manifestOf([fakeServer('a', ['a.one.use'])]), { heartbeatEveryMs: 20 })
    const read = () => Number(readFileSync(launcher.runtime.heartbeatPath, 'utf8'))
    const first = read()
    expect(Number.isFinite(first)).toBe(true)
    await until(() => read() > first)
    await launcher.stop()
    expect(existsSync(launcher.runtime.heartbeatPath)).toBe(false)
  })

  it('skips a server whose required environment is missing and says why', async () => {
    const log = path.join(tempDir(), 'skip.log')
    const manifest = manifestOf([
      { ...fakeServer('needs-helper', ['n.one.use'], { FAKE_LOG: log }), requiredEnv: ['OMNIS_TEST_HELPER'] },
      fakeServer('plain', ['p.one.use']),
    ])
    const { launcher } = await launch(manifest, { env: { PATH: process.env.PATH } })
    expect(launcher.status()[0]).toMatchObject({ id: 'needs-helper', state: 'skipped' })
    expect(launcher.status()[0]?.reason).toBe('required environment not set: OMNIS_TEST_HELPER')
    expect(existsSync(log)).toBe(false)
    expect(launcher.status()[1]?.state).toBe('up')
  })

  it('passes required env through and hides the rest of the parent environment', async () => {
    const log = path.join(tempDir(), 'env.log')
    const manifest = manifestOf([
      { ...fakeServer('env', ['e.one.use'], { FAKE_LOG: log }), requiredEnv: ['OMNIS_TEST_HELPER'], grantedRoots: ['/data/a', '~/docs'] },
    ])
    await launch(manifest, { env: { PATH: process.env.PATH, OMNIS_TEST_HELPER: '/h', OMNIS_TEST_SECRET: 'x' } })
    const [entry] = lines(log)
    expect(entry?.secretVisible).toBe(false)
    expect(JSON.parse(entry?.roots as string)).toEqual(['/data/a', expect.stringMatching(/\/docs$/)])
  })

  it('optionalEnv is passed through when set and never skips the server when unset', async () => {
    const log = path.join(tempDir(), 'optional.log')
    const server = { ...fakeServer('opt', ['o.one.use'], { FAKE_LOG: log }), optionalEnv: ['OMNIS_TEST_OPTIONAL'] }
    const unset = await launch(manifestOf([server]), { env: { PATH: process.env.PATH } })
    expect(unset.launcher.status()[0]?.state).toBe('up')
    const seen = (value: string | undefined) => buildChildEnv(ToolServerSchema.parse(server), unset.launcher.runtime, { PATH: '/bin', OMNIS_TEST_OPTIONAL: value }).OMNIS_TEST_OPTIONAL
    expect(seen(undefined)).toBeUndefined()
    expect(seen('/helper')).toBe('/helper')
  })

  it('credentialEnv: the broker store value reaches the child env as that variable, on every platform, and a missing one leaves it unset', async () => {
    const asked: string[] = []
    const store = (value: string | null | Error) => ({
      get: async (name: string) => {
        asked.push(name)
        if (value instanceof Error) throw value
        return value
      },
    })
    const server = { ...fakeServer('cred', ['cred.one.use']), credentialEnv: { OMNIS_BRIDGE_SECRET: 'omnis-bridge' } }
    const parsed = ToolServerSchema.parse(server)
    expect(parsed.credentialEnv).toEqual({ OMNIS_BRIDGE_SECRET: 'omnis-bridge' })
    const runtime = ensureRuntimeDir({ baseDir: tempDir() })
    const infos = [
      { os: 'win32' as const, env: {}, homedir: 'C:\\Users\\Ana', username: 'Ana' },
      { os: 'linux' as const, env: {}, homedir: '/home/ana', uid: 1000, username: 'ana' },
    ]
    for (const info of infos) {
      const env = buildChildEnv(parsed, runtime, { PATH: '/bin' }, info, { OMNIS_BRIDGE_SECRET: 's'.repeat(64) })
      expect(env.OMNIS_BRIDGE_SECRET).toBe('s'.repeat(64))
    }
    expect(buildChildEnv(parsed, runtime, { PATH: '/bin' }).OMNIS_BRIDGE_SECRET).toBeUndefined()
    // The launcher reads the store before it spawns; a missing or failing credential never stops the server.
    for (const value of [null, new Error('keychain failed with secret-xyz')]) {
      const up = await launch(manifestOf([server]), { credentials: store(value) })
      expect(up.launcher.status()[0]?.state).toBe('up')
    }
    const found = await launch(manifestOf([server]), { credentials: store('v'.repeat(64)) })
    expect(found.launcher.status()[0]?.state).toBe('up')
    expect(asked).toEqual(['omnis-bridge', 'omnis-bridge', 'omnis-bridge'])
  })

  it('the committed manifest resolves the browser bridge secret from the omnis-bridge credential', () => {
    const committed = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    expect(committed.servers.find((server) => server.id === 'browser-bridge')?.credentialEnv).toEqual({ OMNIS_BRIDGE_SECRET: 'omnis-bridge' })
    expect(() => parseManifest({ version: 1, servers: [{ ...fakeServer('x', ['x.one.use']), credentialEnv: { OMNIS_BRIDGE_SECRET: '{{cred:a}}' } }] })).toThrow()
    expect(() => parseManifest({ version: 1, servers: [{ ...fakeServer('x', ['x.one.use']), credentialEnv: { OMNIS_RUNTIME_DIR: 'a' } }] })).toThrow()
  })

  it('refuses a server that advertises a capability without a valid contract', async () => {
    const error = await launch(manifestOf([fakeServer('sloppy', ['sloppy.one.use'], { FAKE_NO_META: '1' })])).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'E_BAD_CAPABILITY' })
    expect((error as Error).message).toMatch(/sloppy advertises sloppy.one.use/)
  })

  it('fails start with a clear error when a command cannot be spawned', async () => {
    const error = await launch(
      manifestOf([{ id: 'ghost', command: '/nonexistent/omnis-tool', enabled: true }]),
    ).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'E_SERVER_START' })
    expect((error as Error).message).toMatch(/tool server ghost did not start: could not spawn .*ENOENT/)
  })
})

describe('process group and availability', () => {
  it('refuses to start unless omnisd is its own process group leader', async () => {
    const log = path.join(tempDir(), 'leader.log')
    const error = await launch(manifestOf([fakeServer('a', ['a.one.use'], { FAKE_LOG: log })]), {
      processPid: 1234,
      resolvePgid: async () => 99,
    }).catch((e: unknown) => e)
    expect(error).toMatchObject({ code: 'E_SERVER_START' })
    expect((error as Error).message).toMatch(/must be started as a process group leader \(pid 1234, group 99\)/)
    expect(existsSync(log)).toBe(false)
  })

  it('hides capabilities of a down server from the retriever and refuses to run them', async () => {
    // Event-driven: wait for the launcher's own `server_down` record instead of polling a wall clock.
    // The 60 s backoff keeps the server down for the rest of the test, so nothing else races.
    let markDown: () => void = () => undefined
    const dying = new Promise<void>((resolve) => {
      markDown = resolve
    })
    const events: Logger = {
      info: () => undefined,
      error: (event, fields) => {
        if (event === 'launcher.server_down' && fields?.server === 'dying') markDown()
      },
    }
    const { launcher, index } = await launch(
      manifestOf([
        fakeServer('steady', ['steady.state.read']),
        fakeServer('dying', ['dying.state.read'], { FAKE_CRASH: 'always' }),
      ]),
      { backoff: { baseMs: 60_000, maxMs: 60_000 }, log: events },
    )
    await dying
    expect(launcher.isAvailable('dying.state.read')).toBe(false)
    const view = withAvailability(index, launcher)
    const hits = (await view.searchTools('Fake capability state read', { limit: 15 })).map((hit) => hit.id)
    expect(hits).toContain('steady.state.read')
    expect(hits).not.toContain('dying.state.read')
    const turn = await view.retrieve('Fake capability state read')
    const offered = turn.tools.filter((tool) => tool.kind === 'capability').map((tool) => tool.id)
    expect(offered).not.toContain('dying.state.read')
    // The unfiltered retriever still has it: the filter is the thing under test.
    expect((await index.searchTools('Fake capability state read', { limit: 15 })).map((hit) => hit.id)).toContain('dying.state.read')

    const inner = { calls: 0, async invoke() { inner.calls += 1; return launcher.callTool('steady.state.read', {}) } }
    const invoker = createLauncherInvoker(launcher, inner)
    const call = (capabilityId: string) => ({ nodeId: 'n', capabilityId, rung: 'T0' as const, args: {}, dryRun: false, idempotencyKey: null, signal: new AbortController().signal })
    const refused = await invoker.invoke(call('dying.state.read'))
    expect(refused.ok).toBe(false)
    expect(refused.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'tool server dying is restarting' })
    expect(inner.calls).toBe(0)
    expect((await invoker.invoke(call('steady.state.read'))).ok).toBe(true)
    expect(inner.calls).toBe(1)
    // With no inner invoker the launcher's own MCP connection serves the call.
    expect((await createLauncherInvoker(launcher).invoke(call('steady.state.read'))).ok).toBe(true)
  }, 30_000)
})

describe('T-403 platform handling (ADR-0010)', () => {
  const winInfo = {
    os: 'win32' as const,
    env: { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\Ana', LOCALAPPDATA: 'C:\\Users\\Ana\\AppData\\Local', SECRET: 'x' },
    homedir: 'C:\\Users\\Ana',
    username: 'Ana',
  }
  const linuxInfo = { os: 'linux' as const, env: {}, homedir: '/home/ana', uid: 1000, username: 'ana' }

  it('manifest accepts Windows absolute roots on Windows only, and known: tokens everywhere', () => {
    const server = { id: 'a', command: 'node', enabled: true }
    expect(parseManifest({ version: 1, servers: [{ ...server, grantedRoots: ['known:documents', 'known:downloads', 'known:desktop', '~/x'] }] }).servers).toHaveLength(1)
    expect(() => parseManifest({ version: 1, servers: [{ ...server, grantedRoots: ['known:music'] }] })).toThrow(/absolute/)
    expect(parseManifest({ version: 1, servers: [{ ...server, grantedRoots: ['data:browser'] }] }).servers).toHaveLength(1)
    expect(() => parseManifest({ version: 1, servers: [{ ...server, grantedRoots: ['data:../x'] }] })).toThrow(/absolute/)
    expect(() => parseManifest({ version: 1, servers: [{ ...server, platforms: ['plan9'] }] })).toThrow(LauncherError)
  })

  it('every committed server declares platforms; gui-automation is darwin only', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    for (const server of manifest.servers) expect(server.platforms, server.id).toBeDefined()
    expect(manifest.servers.find((server) => server.id === 'native-os')?.platforms).toEqual(['darwin', 'linux', 'win32'])
    expect(manifest.servers.find((server) => server.id === 'gui-automation')?.platforms).toEqual(['darwin'])
  })

  it('the default roots resolve through the known folders of the platform', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    const docs = manifest.servers.find((server) => server.id === 'docs')!
    expect(docs.grantedRoots).toEqual(['known:documents', 'known:downloads', 'known:desktop'])
    const runtime = ensureRuntimeDir({ baseDir: tempDir() })
    const roots = (platform: typeof winInfo | typeof linuxInfo) =>
      JSON.parse(buildChildEnv(docs, runtime, {}, platform).OMNIS_GRANTED_ROOTS!) as string[]
    expect(roots(winInfo)).toEqual(['C:\\Users\\Ana\\Documents', 'C:\\Users\\Ana\\Downloads', 'C:\\Users\\Ana\\Desktop'])
    expect(roots(linuxInfo)).toHaveLength(3)
  })

  it('the browser root is a data: token resolved under the data directory of each OS', () => {
    const manifest = parseManifest(JSON.parse(readFileSync(path.join(REPO, 'config/tool-servers.json'), 'utf8')))
    const browser = manifest.servers.find((server) => server.id === 'browser')!
    expect(browser.grantedRoots).toEqual(['data:browser'])
    const runtime = ensureRuntimeDir({ baseDir: tempDir() })
    const roots = (platform: typeof winInfo | typeof linuxInfo) =>
      JSON.parse(buildChildEnv(browser, runtime, {}, platform).OMNIS_GRANTED_ROOTS!) as string[]
    expect(roots(linuxInfo)).toEqual(['/home/ana/.local/share/omnis/browser'])
    expect(roots(winInfo)).toEqual(['C:\\Users\\Ana\\AppData\\Local\\Omnis\\browser'])
  })

  it('a server whose platforms exclude this OS is skipped, with the reason in status', async () => {
    const log = path.join(tempDir(), 'platform.log')
    const gui = { ...fakeServer('gui', ['g.one.use'], { FAKE_LOG: log }), platforms: ['darwin'] }
    const both = fakeServer('both', ['b.one.use'])
    const { launcher } = await launch(manifestOf([gui, both]), { platform: linuxInfo, resolvePgid: async () => 4242 })
    expect(launcher.status()).toEqual([
      expect.objectContaining({ id: 'gui', state: 'skipped', reason: 'not available on linux (runs on darwin)', capabilityIds: [] }),
      expect.objectContaining({ id: 'both', state: 'up' }),
    ])
    expect(existsSync(log)).toBe(false)
    expect(launcher.isAvailable('g.one.use')).toBe(false)
  })

  it('the leader check is skipped on Windows (Job Objects, no process groups)', async () => {
    const { launcher } = await launch(manifestOf([fakeServer('a', ['a.one.use'])]), {
      platform: winInfo,
      processPid: 1234,
      resolvePgid: async () => {
        throw new Error('must not be called')
      },
    })
    expect(launcher.status()[0]?.state).toBe('up')
  })

  it('the helper env var and its alias satisfy requiredEnv and reach the child under both names', async () => {
    const server = { ...fakeServer('h', ['h.one.use']), requiredEnv: ['OMNIS_NATIVE_HELPER'] }
    const aliasOnly = await launch(manifestOf([server]), { env: { PATH: process.env.PATH, OMNIS_MACOS_HELPER: '/h' } })
    expect(aliasOnly.launcher.status()[0]?.state).toBe('up')
    const none = await launch(manifestOf([server]), { env: { PATH: process.env.PATH } })
    expect(none.launcher.status()[0]).toMatchObject({ state: 'skipped', reason: 'required environment not set: OMNIS_NATIVE_HELPER' })
    const parsed = ToolServerSchema.parse(server)
    const env = buildChildEnv(parsed, aliasOnly.launcher.runtime, { OMNIS_MACOS_HELPER: '/h' })
    expect(env).toMatchObject({ OMNIS_NATIVE_HELPER: '/h', OMNIS_MACOS_HELPER: '/h' })
    // A server that never asked for the helper does not get it.
    const plain = buildChildEnv(ToolServerSchema.parse(fakeServer('p', ['p.one.use'])), aliasOnly.launcher.runtime, { OMNIS_MACOS_HELPER: '/h' })
    expect(plain.OMNIS_MACOS_HELPER).toBeUndefined()
  })

  it('child env follows the per-platform allowlist and drops secrets', () => {
    const runtime = ensureRuntimeDir({ baseDir: tempDir() })
    const server = ToolServerSchema.parse(fakeServer('p', ['p.one.use']))
    const win = buildChildEnv(server, runtime, { ...winInfo.env, PATH: 'C:\\x', OPENAI_API_KEY: 'k' }, winInfo)
    expect(win).toMatchObject({ SystemRoot: 'C:\\Windows', PATH: 'C:\\x' })
    expect(win.OPENAI_API_KEY).toBeUndefined()
    expect(win.SECRET).toBeUndefined()
    const linux = buildChildEnv(server, runtime, { XDG_RUNTIME_DIR: '/run/user/1000', HOME: '/home/ana', OPENAI_API_KEY: 'k' }, linuxInfo)
    expect(linux).toMatchObject({ XDG_RUNTIME_DIR: '/run/user/1000', HOME: '/home/ana' })
    expect(linux.OPENAI_API_KEY).toBeUndefined()
  })

  it('the runtime dir comes from the platform layer and keeps the lock and heartbeat names', () => {
    const base = tempDir()
    const runtime = ensureRuntimeDir({ baseDir: base })
    expect(runtime.dir).toBe(path.join(base, 'omnis'))
    expect(runtime.lockPath).toBe(path.join(runtime.dir, 'input.lock'))
    expect(runtime.heartbeatPath).toBe(path.join(runtime.dir, 'heartbeat'))
  })
})
