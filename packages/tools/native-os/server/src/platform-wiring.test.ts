import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HelperCall, HelperSession, HelperToolResult } from './bridge.js'
import { createAudioTools } from './groups/audio.js'
import { createConnectivityTools } from './groups/connectivity.js'
import { createHelperPowerHost, createPowerTools, defaultPowerHost, type PowerHost } from './groups/power.js'
import { gateByCapabilities, isGateReason, parseCapabilities, type HelperCapabilities } from './helper-session.js'
import type { NativeOsTool } from './registry.js'

/** T-405 unit cases for the capability gate and the per-platform semantics, on an injected OS. */

const ok = (after: unknown, before: unknown = null, dry = false): HelperToolResult => ({
  ok: true,
  dry_run: dry,
  before,
  after,
  undo_handle: null,
  undo_unavailable_reason: 'fake',
})

const fail = (code: 'E_UNSUPPORTED' | 'E_DENIED' | 'E_TIMEOUT', explanation: string): HelperToolResult => ({
  ok: false,
  dry_run: false,
  before: null,
  after: null,
  undo_handle: null,
  undo_unavailable_reason: 'fake',
  error: { code, explanation },
})

function session(handler: (request: HelperCall) => HelperToolResult): HelperSession & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    async call(request) {
      calls.push(request.method)
      return handler(request)
    },
    close() {},
  }
}

const ctx = (dryRun: boolean, key?: string) => ({ dryRun, idempotencyKey: key, signal: undefined })

function tool(tools: readonly NativeOsTool[], id: string): NativeOsTool {
  const found = tools.find((item) => item.id === id)
  if (!found) throw new Error(`missing ${id}`)
  return found
}

describe('helper.capabilities parsing', () => {
  it('reads the method list from after.methods', () => {
    const listed = parseCapabilities(ok({ methods: ['a.b', 'c.d'] }))
    expect(listed).toEqual(new Set(['a.b', 'c.d']))
  })

  it('an "unknown method" reply (the Swift helper) means every method is supported', () => {
    expect(parseCapabilities(fail('E_UNSUPPORTED', 'the helper does not implement that method'))).toBe('all')
  })

  it('anything else is not an answer', () => {
    expect(parseCapabilities(fail('E_TIMEOUT', 'the helper did not respond before the deadline'))).toBeUndefined()
    expect(parseCapabilities(ok({ methods: [1] }))).toBeUndefined()
    expect(parseCapabilities(ok({}))).toBeUndefined()
  })

  it('recognises only its own gate reason', () => {
    expect(isGateReason('audio.apps.list is not available on Windows')).toBe(true)
    expect(isGateReason('the helper refused: /Users/x/secret')).toBe(false)
  })
})

describe('capability gate', () => {
  const listing = (methods: string[]) => (request: HelperCall) =>
    request.method === 'helper.capabilities' ? ok({ methods }) : ok({ served: request.method })

  it('an unlisted method is E_UNSUPPORTED with an OS reason and never reaches the helper', async () => {
    const inner = session(listing(['audio.read_output', 'helper.capabilities']))
    const gated = gateByCapabilities(inner, {}, 'win32')
    const result = await gated.call({ id: '1', method: 'display.brightness.read' })
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'display.brightness.read is not available on Windows' })
    expect(inner.calls).toEqual(['helper.capabilities'])
    expect((await gated.call({ id: '2', method: 'audio.read_output' })).ok).toBe(true)
  })

  it('the list is cached per binary: a second session does not ask again', async () => {
    const cache: { value?: HelperCapabilities } = {}
    const first = session(listing(['a.b']))
    await gateByCapabilities(first, cache, 'linux').call({ id: '1', method: 'a.b' })
    const second = session(listing(['a.b']))
    await gateByCapabilities(second, cache, 'linux').call({ id: '1', method: 'a.b' })
    expect(first.calls).toEqual(['helper.capabilities', 'a.b'])
    expect(second.calls).toEqual(['a.b'])
  })

  it('a failed capabilities call is not cached and does not block the call', async () => {
    let first = true
    const inner = session((request) => {
      if (request.method === 'helper.capabilities') {
        if (first) {
          first = false
          return fail('E_TIMEOUT', 'the helper did not respond before the deadline')
        }
        return ok({ methods: ['x.y'] })
      }
      return ok({ served: request.method })
    })
    const gated = gateByCapabilities(inner, {}, 'linux')
    expect((await gated.call({ id: '1', method: 'q.r' })).ok).toBe(true)
    expect((await gated.call({ id: '2', method: 'q.r' })).error?.explanation).toBe('q.r is not available on Linux')
  })
})

describe('power on a non-macOS system', () => {
  const reading = (profile: 'balanced' | 'high_performance' | null, battery: boolean) => ({
    profile,
    privileged: false,
    battery: battery
      ? { percent: 50, source: 'battery' as const, charging: false, minutes_remaining: 60, health: 'normal' as const, cycles: 1 }
      : null,
    consumers: [],
    cpu_percent: 5,
    per_core: [5],
    used_bytes: 1,
    cached_bytes: 1,
    free_bytes: 1,
    read_bytes_per_sec: 0,
    write_bytes_per_sec: 0,
    gpu_percent: null,
    anomalies: [],
  })

  function host(value: ReturnType<typeof reading>): PowerHost {
    return {
      read: async () => ({ ok: true, value }),
      setProfile: async () => ({ ok: true, value: true }),
      applyTransition: async () => ({ ok: true, value: true }),
    }
  }

  it('High Performance is a profile on Linux and still refused on macOS', async () => {
    const linux = createPowerTools({ host: host(reading('balanced', true)), os: 'linux' })
    const planned = await tool(linux, 'native.power.profile').run({ profile: 'high_performance' }, ctx(true))
    expect(planned).toMatchObject({ ok: true, before: { profile: 'balanced' }, after: { profile: 'high_performance' } })
    const applied = await tool(linux, 'native.power.profile').run({ profile: 'high_performance' }, ctx(false, 'hp'))
    expect(applied.undo_handle).toBe('power.profile:balanced')
    const mac = createPowerTools({ host: host(reading('balanced', true)), os: 'darwin' })
    const refused = await tool(mac, 'native.power.profile').run({ profile: 'high_performance' }, ctx(true))
    expect(refused.error?.code).toBe('E_UNSUPPORTED')
  })

  it('a reading from the helper accepts high_performance', async () => {
    const helper = session((request) => {
      if (request.method === 'power.battery') return ok({ percent: 80, source: 'ac', charging: true, minutes_remaining: null, health: 'normal', cycles: null, consumers: [] })
      if (request.method === 'power.resources') return ok({ cpu_percent: 1, per_core: [1], memory: { used_bytes: 1, cached_bytes: 1, free_bytes: 1 }, disk: { read_bytes_per_sec: 0, write_bytes_per_sec: 0 }, gpu_percent: null, anomalies: [] })
      return ok({ profile: 'high_performance' })
    })
    const read = await createHelperPowerHost(helper).read()
    expect(read.ok && read.value.profile).toBe('high_performance')
  })

  it('a desktop: no battery still returns the resources reading, and the battery tool says why', async () => {
    const helper = session((request) => {
      if (request.method === 'power.battery') return fail('E_UNSUPPORTED', 'this system has no battery')
      if (request.method === 'power.resources') return ok({ cpu_percent: 9, per_core: [9], memory: { used_bytes: 4, cached_bytes: 1, free_bytes: 2 }, disk: { read_bytes_per_sec: 0, write_bytes_per_sec: 0 }, gpu_percent: null, anomalies: [] })
      return ok({ profile: 'balanced' })
    })
    const tools = createPowerTools({ host: createHelperPowerHost(helper), os: 'linux' })
    const resources = await tool(tools, 'native.diag.resources').run({}, ctx(false))
    expect(resources).toMatchObject({ ok: true, after: { cpu_percent: 9 } })
    const battery = await tool(tools, 'native.power.battery').run({}, ctx(false))
    expect(battery.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'this system has no battery' })
  })

  it('without a helper the local pmset fallback exists only on macOS', async () => {
    // No helper configured, whatever the ambient env says (the Linux container exports one).
    vi.stubEnv('OMNIS_NATIVE_HELPER', undefined)
    vi.stubEnv('OMNIS_MACOS_HELPER', undefined)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const ran: string[][] = []
    const run = async (argv: readonly string[]) => {
      ran.push([...argv])
      return { status: 1, stdout: '' }
    }
    const linux = await defaultPowerHost(run, 'linux').read()
    expect(linux).toMatchObject({ ok: false, code: 'E_UNSUPPORTED' })
    expect(ran).toEqual([])
    await defaultPowerHost(run, 'darwin').read()
    expect(ran.length).toBeGreaterThan(0)
  })
})

describe('per-app volume', () => {
  const apps = [
    { id: '7', name: 'Player', pid: 1, volume: 90, muted: false },
    { id: '8', name: 'Other', pid: 2, volume: 20, muted: false },
  ]
  const port = () =>
    session((request) => {
      if (request.method === 'audio.apps.list') return ok({ apps })
      if (request.method === 'audio.apps.set_volume') return ok([{ id: '7', name: 'Player', volume: Number(request.params?.volume) }], [apps[0]], request.dry_run === true)
      return fail('E_UNSUPPORTED', 'the helper does not implement that method')
    })

  it('uses audio.apps.list and audio.apps.set_volume off macOS', async () => {
    const helper = port()
    const app = tool(createAudioTools(helper, 'linux'), 'native.audio.app_volume')
    const listed = await app.run({ app: 'player', action: 'list' }, ctx(true))
    expect(listed).toMatchObject({ ok: true, after: { apps: [{ id: '7', name: 'Player', volume: 90 }] } })
    const set = await app.run({ app: 'Player', action: 'set', level: 30 }, ctx(false, 'k'))
    expect(set).toMatchObject({ ok: true, before: [{ id: '7' }], after: [{ id: '7', volume: 30 }] })
    expect(helper.calls).toEqual(['audio.apps.list', 'audio.apps.set_volume'])
    const muted = await app.run({ app: 'Player', action: 'mute' }, ctx(false, 'm'))
    expect(muted.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'muting a single application is not available on this system' })
  })

  it('stays E_UNSUPPORTED on macOS without calling the helper', async () => {
    const helper = port()
    const result = await tool(createAudioTools(helper, 'darwin'), 'native.audio.app_volume').run({ app: 'Player', action: 'list' }, ctx(true))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(helper.calls).toEqual([])
  })

  it('passes the capability gate reason through', async () => {
    const helper = session(() => fail('E_UNSUPPORTED', 'audio.apps.list is not available on Windows'))
    const result = await tool(createAudioTools(helper, 'win32'), 'native.audio.app_volume').run({ app: 'x', action: 'list' }, ctx(true))
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'audio.apps.list is not available on Windows' })
  })
})

describe('mount points', () => {
  it('the eject list reports the mount point the helper returned', async () => {
    const helper = session((request) =>
      request.method === 'storage.volumes' ? ok({ volumes: [{ label: 'STICK', mount: '/media/ana/STICK' }, { label: 'ODD', mount: 'relative/path' }] }) : fail('E_UNSUPPORTED', 'unused'),
    )
    const tools = createConnectivityTools({ session: helper })
    const result = await tool([tools.eject], 'native.storage.eject').run({ action: 'list' }, ctx(true))
    const volumes = (result.after as { volumes: { label: string; mount: string | null }[] }).volumes
    expect(volumes[0]).toEqual({ label: 'STICK', mount: '/media/ana/STICK' })
    // A mount point that is not an absolute path is not trusted; the fallback is macOS-only.
    expect(volumes[1]?.mount).toBe(process.platform === 'darwin' ? '/Volumes/ODD' : null)
  })
})
