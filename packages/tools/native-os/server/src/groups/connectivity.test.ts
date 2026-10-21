import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { CapabilitySchema, ToolResultSchema } from '../../../../../../packages/capability-spec/src/index.ts'
import type { HelperCall, HelperToolResult } from '../bridge.js'
import type { NativeOsTool, NativeOsToolResult } from '../registry.js'
import {
  BACKLIGHT_EXPLANATION,
  CONNECTIVITY_HELPER_METHODS,
  CREDENTIAL_EXPLANATION,
  HOTSPOT_EXPLANATION,
  PAIRING_EXPLANATION,
  createConnectivityTools,
  type ConnectivityLog,
  type CredentialResolver,
} from './connectivity.js'

const SECRET = 'office-psk-should-not-leak-9921'
const live = { dryRun: false, idempotencyKey: 'once', signal: undefined }
const preview = { dryRun: true, idempotencyKey: undefined, signal: undefined }

function helperOk(after: unknown, dryRun = false): HelperToolResult {
  return {
    ok: true,
    dry_run: dryRun,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'helper fixture',
  }
}

function helperFail(code: 'E_DENIED' | 'E_TIMEOUT' | 'E_UNSUPPORTED', explanation: string): HelperToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: { password: SECRET },
    undo_handle: null,
    undo_unavailable_reason: 'helper fixture failed',
    error: { code, explanation },
  }
}

function session(handler: (call: HelperCall) => HelperToolResult): HelperCall[] & { session: { call(request: HelperCall): Promise<HelperToolResult>; close(): void } } {
  const calls: HelperCall[] = []
  const api = {
    calls,
    session: {
      async call(request: HelperCall) {
        calls.push(request)
        return handler(request)
      },
      close() {},
    },
  }
  return Object.assign(calls, { session: api.session })
}

async function call(tool: NativeOsTool, args: unknown, ctx: typeof live | typeof preview): Promise<NativeOsToolResult> {
  const result = await tool.run(args, ctx)
  expect(ToolResultSchema.safeParse(result).success).toBe(true)
  return result
}

function methods(calls: readonly HelperCall[]): string[] {
  return calls.map((entry) => entry.method)
}

describe('T-103 connectivity', () => {
  it('connectivity capabilities match the contract', () => {
    const tools = createConnectivityTools()
    const expected = [
      { tool: tools.wifi, rungs: ['T0'] },
      { tool: tools.bluetooth, rungs: ['T0', 'T4'] },
      { tool: tools.hotspot, rungs: ['T4'] },
      { tool: tools.airplane, rungs: ['T0'] },
      { tool: tools.input, rungs: ['T0', 'T4'] },
      { tool: tools.eject, rungs: ['T0'] },
    ]
    for (const { tool, rungs } of expected) {
      expect(tool.tier).toBe(1)
      expect(tool.dry_run).toBe(true)
      expect(tool.idempotency_key).toBe(tool.id)
      expect(tool.tier_escalation).toEqual([])
      expect(tool.rungs).toEqual(rungs)
      expect(
        CapabilitySchema.parse({
          id: tool.id,
          tier: tool.tier,
          rungs: [...tool.rungs],
          dry_run: tool.dry_run,
          idempotency_key: tool.idempotency_key,
          tier_escalation: [...tool.tier_escalation],
        }),
      ).toMatchObject({ id: tool.id, tier: 1 })
    }
  })

  it('an argument cannot lower a connectivity tier', async () => {
    const calls = session(() => helperOk({ power: 'on' }))
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.wifi, { action: 'set_power', enabled: false, tier: 0 }, live)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'arguments do not match the schema' })
    expect(tools.wifi.tier).toBe(1)
    expect(calls).toHaveLength(0)
    expect(JSON.stringify(result)).not.toContain('tier')
  })

  it('Eject lists blocking processes', async () => {
    const pathLeak = '/Users/abcd/secret-file-body'
    const nameLeak = 'sk-shouldnotleakextra'
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.volumes) return helperOk({ volumes: [{ label: 'BACKUP', mount: pathLeak }] })
      if (request.method === CONNECTIVITY_HELPER_METHODS.blockers) {
        return helperOk({
          blockers: [
            { pid: 42, name: 'Finder', path: pathLeak, command: nameLeak },
            { pid: 7, name: nameLeak, path: pathLeak },
          ],
        })
      }
      return helperFail('E_UNSUPPORTED', 'eject should not run')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.eject, { action: 'eject', volume: 'BACKUP' }, live)
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'open files are blocking eject' })
    expect(result.before).toEqual({
      volume: 'BACKUP',
      blockers: [
        { pid: 42, name: 'Finder' },
        { pid: 7, name: 'unknown' },
      ],
    })
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.eject)
    const body = JSON.stringify(result)
    expect(body).not.toContain(pathLeak)
    expect(body).not.toContain(nameLeak)
  })

  it('airplane mode restores prior radio states', async () => {
    let radios = { wifi: 'on' as const, bluetooth: 'off' as const }
    const sets: Array<{ wifi: string; bluetooth: string }> = []
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.radiosRead) return helperOk({ ...radios })
      if (request.method === CONNECTIVITY_HELPER_METHODS.radiosSet && request.params) {
        radios = { wifi: request.params.wifi === 'off' ? 'off' : 'on', bluetooth: request.params.bluetooth === 'off' ? 'off' : 'on' }
        sets.push({ ...request.params })
        return helperOk({ ...radios })
      }
      return helperFail('E_UNSUPPORTED', 'unexpected')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const first = await call(tools.airplane, { action: 'on' }, live)
    const second = await call(tools.airplane, { action: 'on' }, live)
    const restored = await call(tools.airplane, { action: 'off' }, live)
    expect(first.ok).toBe(true)
    expect(first.after).toMatchObject({ wifi: 'off', bluetooth: 'off', cellular: 'absent', prior: { wifi: 'on', bluetooth: 'off' } })
    expect(second.ok).toBe(true)
    expect(second.undo_handle).toBeNull()
    expect(restored.ok).toBe(true)
    expect(restored.after).toMatchObject({ wifi: 'on', bluetooth: 'off', cellular: 'absent' })
    expect(sets).toEqual([
      { wifi: 'off', bluetooth: 'off' },
      { wifi: 'on', bluetooth: 'off' },
    ])
    expect(radios).toEqual({ wifi: 'on', bluetooth: 'off' })
  })

  it('Wi-Fi passwords come only from the credential broker', async () => {
    const lines: string[] = []
    const log: ConnectivityLog = {
      info(event, fields) {
        lines.push(JSON.stringify({ event, fields }))
      },
      error(event, fields) {
        lines.push(JSON.stringify({ event, fields }))
      },
    }
    let resolves = 0
    const broker: CredentialResolver = {
      async resolve(reference) {
        resolves += 1
        expect(reference).toBe('{{cred:office}}')
        return SECRET
      },
    }
    let joined: string | null = null
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiStatus) {
        return helperOk({ power: 'on', ssid: joined, ip: null, gateway: null, subnet: null, note: SECRET })
      }
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiConnect) {
        joined = request.params?.ssid ?? null
        return helperOk({ ssid: joined, password: SECRET, note: SECRET })
      }
      return helperFail('E_UNSUPPORTED', SECRET)
    })
    const tools = createConnectivityTools({ session: calls.session, broker, log })
    const dry = await call(tools.wifi, { action: 'connect', ssid: 'Office_5GHz', credential: '{{cred:office}}' }, preview)
    expect(dry.ok).toBe(true)
    expect(dry.dry_run).toBe(true)
    expect(resolves).toBe(0)
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiConnect)

    const connected = await call(tools.wifi, { action: 'connect', ssid: 'Office_5GHz', credential: '{{cred:office}}' }, live)
    expect(connected.ok).toBe(true)
    expect(connected.after).toMatchObject({ power: 'on', ssid: 'Office_5GHz' })
    expect(resolves).toBe(1)
    const connect = calls.find((entry) => entry.method === CONNECTIVITY_HELPER_METHODS.wifiConnect)
    expect(connect?.params).toEqual({ ssid: 'Office_5GHz', password: SECRET })
    expect(JSON.stringify(connected)).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)

    resolves = 0
    calls.length = 0
    const raw = await call(tools.wifi, { action: 'connect', ssid: 'Office_5GHz', credential: SECRET }, live)
    expect(raw.error).toEqual({ code: 'E_DENIED', explanation: CREDENTIAL_EXPLANATION })
    expect(resolves).toBe(0)
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiConnect)
    expect(JSON.stringify(raw)).not.toContain(SECRET)

    const extra = await call(tools.wifi, { action: 'connect', ssid: 'Office_5GHz', password: SECRET }, live)
    expect(extra.error?.explanation).toBe('arguments do not match the schema')
    expect(JSON.stringify(extra)).not.toContain(SECRET)
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiConnect)
  })

  it('a missing credential returns E_DENIED and does not call net.wifi.connect', async () => {
    const lines: string[] = []
    const log: ConnectivityLog = {
      info(event, fields) {
        lines.push(JSON.stringify({ event, fields }))
      },
      error(event, fields) {
        lines.push(JSON.stringify({ event, fields }))
      },
    }
    const broker: CredentialResolver = {
      resolve() {
        return Promise.reject(new Error(`store failed ${SECRET}`))
      },
    }
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiStatus) {
        return helperOk({ power: 'on', ssid: null, ip: null, gateway: null, subnet: null })
      }
      return helperFail('E_UNSUPPORTED', SECRET)
    })
    const tools = createConnectivityTools({ session: calls.session, broker, log })
    const result = await call(tools.wifi, { action: 'connect', ssid: 'Office_5GHz', credential: '{{cred:office}}' }, live)
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'missing credential {{cred:office}}' })
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiConnect)
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(JSON.stringify(result.error)).not.toContain(SECRET)
    expect(lines.join('\n')).not.toContain(SECRET)
  })

  it('wifi set_power returns E_DENIED when the helper refuses', async () => {
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiStatus) {
        return helperOk({ power: 'on', ssid: null, ip: null, gateway: null, subnet: null })
      }
      return helperFail('E_DENIED', `refused ${SECRET}`)
    })
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.wifi, { action: 'set_power', enabled: false }, live)
    expect(result.error).toEqual({ code: 'E_DENIED', explanation: 'permission was refused' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
    expect(methods(calls).filter((method) => method === CONNECTIVITY_HELPER_METHODS.wifiPower)).toEqual([
      CONNECTIVITY_HELPER_METHODS.wifiPower,
    ])
  })

  it('bluetooth pair of an unknown device returns E_UNSUPPORTED', async () => {
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.btStatus) {
        return helperOk({
          power: 'on',
          devices: [{ name: 'Keyboard', address: 'aa:bb:cc:dd:ee:ff', paired: false, connected: false, battery_percent: null }],
        })
      }
      return helperFail('E_UNSUPPORTED', 'connect should not run')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.bluetooth, { action: 'pair', address: 'AA:BB:CC:DD:EE:FF' }, live)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: PAIRING_EXPLANATION })
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.btConnect)
  })

  it('airplane mode returns E_TIMEOUT and does not change radios when the read fails', async () => {
    const calls = session(() => helperFail('E_TIMEOUT', `stalled ${SECRET}`))
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.airplane, { action: 'on' }, live)
    expect(result.error).toEqual({ code: 'E_TIMEOUT', explanation: 'the helper did not respond before the deadline' })
    expect(methods(calls)).toEqual([CONNECTIVITY_HELPER_METHODS.radiosRead])
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  it('hotspot returns E_UNSUPPORTED', async () => {
    const calls = session(() => {
      throw new Error(SECRET)
    })
    const tools = createConnectivityTools({ session: calls.session })
    const leaked = await call(tools.hotspot, { action: 'enable', passkey: SECRET }, live)
    expect(leaked.error?.explanation).toBe('arguments do not match the schema')
    expect(JSON.stringify(leaked)).not.toContain(SECRET)
    const result = await call(tools.hotspot, { action: 'enable' }, live)
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: HOTSPOT_EXPLANATION })
    expect(calls).toHaveLength(0)
  })

  it('keyboard backlight returns E_UNSUPPORTED and does not write other input settings', async () => {
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.inputRead) {
        return helperOk({
          keyboard_backlight: null,
          backlight_supported: false,
          scroll: 'standard',
          pointer_acceleration: 1,
          tracking_speed: 1,
          double_click_threshold_ms: 500,
        })
      }
      return helperFail('E_UNSUPPORTED', 'write should not run')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(
      tools.input,
      { action: 'set', keyboard_backlight: 0, scroll: 'natural' },
      live,
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: BACKLIGHT_EXPLANATION })
    expect(methods(calls)).toEqual([CONNECTIVITY_HELPER_METHODS.inputRead])
  })

  it('eject of a missing volume returns E_UNSUPPORTED', async () => {
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.volumes) return helperOk({ volumes: [] })
      return helperFail('E_UNSUPPORTED', 'eject should not run')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.eject, { action: 'eject', volume: 'BACKUP' }, live)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'that volume is not mounted' })
    expect(methods(calls)).toEqual([CONNECTIVITY_HELPER_METHODS.volumes])
  })

  it('dry_run previews mutations without applying them', async () => {
    const wifi = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiStatus) {
        return helperOk({ power: 'on', ssid: 'Office_5GHz', ip: null, gateway: null, subnet: null })
      }
      return helperFail('E_UNSUPPORTED', 'write')
    })
    const radios = session(() => helperOk({ wifi: 'on', bluetooth: 'on' }))
    const bt = session(() => helperOk({ power: 'on', devices: [] }))
    const input = session(() =>
      helperOk({
        keyboard_backlight: 40,
        backlight_supported: true,
        scroll: 'standard',
        pointer_acceleration: 1,
        tracking_speed: 1,
        double_click_threshold_ms: 500,
      }),
    )
    const disk = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.volumes) return helperOk({ volumes: [{ label: 'BACKUP' }] })
      if (request.method === CONNECTIVITY_HELPER_METHODS.blockers) return helperOk({ blockers: [] })
      return helperFail('E_UNSUPPORTED', 'eject')
    })
    const wifiTools = createConnectivityTools({ session: wifi.session })
    const airTools = createConnectivityTools({ session: radios.session })
    const btTools = createConnectivityTools({ session: bt.session })
    const inputTools = createConnectivityTools({ session: input.session })
    const diskTools = createConnectivityTools({ session: disk.session })
    expect((await call(wifiTools.wifi, { action: 'set_power', enabled: false }, preview)).dry_run).toBe(true)
    expect((await call(airTools.airplane, { action: 'on' }, preview)).after).toMatchObject({ wifi: 'off', bluetooth: 'off' })
    expect((await call(btTools.bluetooth, { action: 'set_power', enabled: false }, preview)).dry_run).toBe(true)
    expect((await call(inputTools.input, { action: 'set', scroll: 'natural' }, preview)).after).toMatchObject({ scroll: 'natural' })
    expect((await call(diskTools.eject, { action: 'eject', volume: 'BACKUP' }, preview)).after).toMatchObject({ ejected: true })
    expect(methods(wifi)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiPower)
    expect(methods(radios)).not.toContain(CONNECTIVITY_HELPER_METHODS.radiosSet)
    expect(methods(bt)).not.toContain(CONNECTIVITY_HELPER_METHODS.btPower)
    expect(methods(input)).not.toContain(CONNECTIVITY_HELPER_METHODS.inputWrite)
    expect(methods(disk)).not.toContain(CONNECTIVITY_HELPER_METHODS.eject)
  })

  it('a live mutation without an idempotency key does not apply', async () => {
    const calls = session(() => helperOk({ power: 'on', ssid: null, ip: null, gateway: null, subnet: null }))
    const tools = createConnectivityTools({ session: calls.session })
    const result = await call(tools.wifi, { action: 'set_power', enabled: false }, { dryRun: false, idempotencyKey: undefined, signal: undefined })
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'a mutation requires an idempotency key on the call' })
    expect(methods(calls)).not.toContain(CONNECTIVITY_HELPER_METHODS.wifiPower)
  })

  it('wifi set_power is idempotent and undo restores the previous power', async () => {
    let power: 'on' | 'off' = 'on'
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiStatus) {
        return helperOk({ power, ssid: null, ip: null, gateway: null, subnet: null })
      }
      if (request.method === CONNECTIVITY_HELPER_METHODS.wifiPower && request.params) {
        power = request.params.enabled === 'true' ? 'on' : 'off'
        return helperOk({ power })
      }
      return helperFail('E_UNSUPPORTED', 'unexpected')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const first = await call(tools.wifi, { action: 'set_power', enabled: false }, live)
    const second = await call(tools.wifi, { action: 'set_power', enabled: false }, live)
    expect(first.undo_handle).toMatch(/^undo_/)
    expect(second.undo_handle).toBeNull()
    expect(second.undo_unavailable_reason).toBe('already in the requested state')
    const undone = await call(tools.wifi, { action: 'undo', handle: first.undo_handle }, live)
    expect(undone.ok).toBe(true)
    expect(power).toBe('on')
    expect(calls.filter((entry) => entry.method === CONNECTIVITY_HELPER_METHODS.wifiPower).map((entry) => entry.params?.enabled)).toEqual([
      'false',
      'true',
    ])
  })

  it('eject undo remounts the volume', async () => {
    const calls = session((request) => {
      if (request.method === CONNECTIVITY_HELPER_METHODS.volumes) return helperOk({ volumes: [{ label: 'BACKUP' }] })
      if (request.method === CONNECTIVITY_HELPER_METHODS.blockers) return helperOk({ blockers: [] })
      if (request.method === CONNECTIVITY_HELPER_METHODS.eject || request.method === CONNECTIVITY_HELPER_METHODS.mount) {
        return helperOk({ label: request.params?.label })
      }
      return helperFail('E_UNSUPPORTED', 'unexpected')
    })
    const tools = createConnectivityTools({ session: calls.session })
    const ejected = await call(tools.eject, { action: 'eject', volume: '/Volumes/BACKUP' }, live)
    expect(ejected.ok).toBe(true)
    expect(ejected.before).toEqual({ volume: 'BACKUP', blockers: [] })
    const undone = await call(tools.eject, { action: 'undo', handle: ejected.undo_handle }, live)
    expect(undone.ok).toBe(true)
    expect(calls.filter((entry) => entry.method === CONNECTIVITY_HELPER_METHODS.mount).map((entry) => entry.params)).toEqual([
      { label: 'BACKUP' },
    ])
  })

  it('the default registry does not spawn a helper', async () => {
    const source = readFileSync(new URL('./connectivity.ts', import.meta.url), 'utf8')
    expect(source).not.toContain('child_process')
    expect(source).not.toContain('networksetup')
    expect(source).not.toContain('diskutil')
    const result = await call(createConnectivityTools().wifi, { action: 'status' }, live)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the helper cannot perform that operation' })
  })
})
