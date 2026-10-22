import { describe, expect, it, onTestFinished, vi } from 'vitest'
import type { HelperCall, HelperToolResult } from '../bridge.js'
import type { NativeOsServer, NativeOsToolResult } from '../registry.js'
import { PER_APP_AUDIO_EXPLANATION, createAudioTools, register, type AudioPort } from './audio.js'

const CODES = ['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'] as const

interface Device {
  id: string
  name: string
}

class FakeAudio {
  volume = 40
  muted = false
  gain = 20
  gainDevice = 'mic'
  inputId: string | null = 'mic'
  outputId: string | null = 'spk'
  inputs: Device[] = [{ id: 'mic', name: 'Microphone' }]
  outputs: Device[] = [
    { id: 'spk', name: 'Speakers' },
    { id: 'hp', name: 'Headphones' },
  ]
  calls: string[] = []
  failRead: 'E_DENIED' | 'E_TIMEOUT' | undefined
  failWrite: 'E_DENIED' | 'E_TIMEOUT' | undefined
  explanation = 'the helper refused'
  gainLie: number | undefined
  private gainReads = 0

  port(): AudioPort {
    return {
      call: (request) => Promise.resolve(this.handle(request)),
    }
  }

  writes(): string[] {
    return this.calls.filter(
      (method) => method === 'audio.write_output' || method === 'audio.set_route' || method === 'audio.write_input_gain',
    )
  }

  handle(request: HelperCall): HelperToolResult {
    this.calls.push(request.method)
    const reading =
      request.method === 'audio.read_output' ||
      request.method === 'audio.list_devices' ||
      request.method === 'audio.read_input_gain'
    const writing =
      request.method === 'audio.write_output' ||
      request.method === 'audio.set_route' ||
      request.method === 'audio.write_input_gain'
    if (reading && this.failRead) return helperFail(this.failRead, this.explanation)
    if (writing && this.failWrite) return helperFail(this.failWrite, this.explanation)
    if (request.method === 'audio.read_output') return helperOk({ volume: this.volume, muted: this.muted })
    if (request.method === 'audio.write_output') {
      this.volume = Number(request.params?.volume)
      this.muted = request.params?.muted === 'true'
      return helperOk(null, false)
    }
    if (request.method === 'audio.list_devices') {
      return helperOk({
        inputs: this.inputs.map((device) => ({ ...device })),
        outputs: this.outputs.map((device) => ({ ...device })),
        input_id: this.inputId,
        output_id: this.outputId,
      })
    }
    if (request.method === 'audio.set_route') {
      const deviceId = request.params?.device_id ?? null
      if (request.params?.role === 'input') this.inputId = deviceId
      if (request.params?.role === 'output') this.outputId = deviceId
      return helperOk(null, false)
    }
    if (request.method === 'audio.read_input_gain') {
      this.gainReads += 1
      const gain = this.gainReads >= 2 && this.gainLie !== undefined ? this.gainLie : this.gain
      return helperOk({ gain, device_id: this.gainDevice })
    }
    if (request.method === 'audio.write_input_gain') {
      this.gain = Number(request.params?.gain)
      if (request.params?.device_id) this.gainDevice = request.params.device_id
      return helperOk(null, false)
    }
    return helperFail('E_UNSUPPORTED', 'the helper does not implement that method')
  }
}

function helperOk(after: unknown, dryRun = true): HelperToolResult {
  return {
    ok: true,
    dry_run: dryRun,
    before: null,
    after,
    undo_handle: null,
    undo_unavailable_reason: 'fixture',
  }
}

function helperFail(code: 'E_DENIED' | 'E_TIMEOUT' | 'E_UNSUPPORTED' | 'E_PARTIAL', explanation: string): HelperToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: null,
    undo_handle: null,
    undo_unavailable_reason: 'fixture',
    error: { code, explanation },
  }
}

function expectResult(result: NativeOsToolResult): void {
  expect(typeof result.dry_run).toBe('boolean')
  expect('before' in result).toBe(true)
  expect('after' in result).toBe(true)
  if (result.undo_handle === null) {
    expect(result.undo_unavailable_reason?.length).toBeGreaterThan(0)
  } else {
    expect(result.undo_handle.length).toBeGreaterThan(0)
    expect(result.undo_unavailable_reason).toBeUndefined()
  }
  if (result.ok) {
    expect(result.error).toBeUndefined()
  } else {
    expect(CODES).toContain(result.error?.code)
    expect(result.error?.explanation.length).toBeGreaterThan(0)
  }
}

function live(idempotencyKey: string) {
  return { dryRun: false, idempotencyKey, signal: undefined }
}

function dry() {
  return { dryRun: true, idempotencyKey: undefined, signal: undefined }
}

function harness(fake = new FakeAudio()) {
  const tools = createAudioTools(fake.port(), 'darwin')
  return {
    fake,
    tool(id: string) {
      const found = tools.find((item) => item.id === id)
      if (!found) throw new Error(id)
      return found
    },
  }
}

describe('T-101 native audio', () => {
  it('Each capability has dry_run and before/after', async () => {
    const { fake, tool } = harness()
    const specs = [
      tool('native.audio.set_volume'),
      tool('native.audio.app_volume'),
      tool('native.audio.set_route'),
      tool('native.audio.set_input_gain'),
    ]
    expect(specs.map((item) => item.rungs)).toEqual([['T0'], ['T2'], ['T0'], ['T0', 'T4']])
    for (const item of specs) {
      expect(item.tier).toBe(1)
      expect(item.dry_run).toBe(true)
      expect(item.idempotency_key).toBe(item.id)
      expect(item.tier_escalation).toEqual([])
      expect(item.rungs).not.toContain('T5')
      expect(item.args.toJSONSchema()).toMatchObject({ type: 'object', additionalProperties: false })
    }

    const volume = await tool('native.audio.set_volume').run({ action: 'set', level: 10 }, dry())
    const route = await tool('native.audio.set_route').run(
      { action: 'set', role: 'output', device_id: 'hp' },
      dry(),
    )
    const gain = await tool('native.audio.set_input_gain').run({ action: 'set', gain: 55 }, dry())
    const app = await tool('native.audio.app_volume').run({ app: 'Zoom', action: 'set', level: 20 }, dry())
    for (const result of [volume, route, gain, app]) expectResult(result)
    expect(volume).toMatchObject({
      ok: true,
      dry_run: true,
      before: { volume: 40, muted: false },
      after: { volume: 10, muted: false },
      undo_handle: null,
    })
    expect(route).toMatchObject({
      ok: true,
      dry_run: true,
      before: { output_id: 'spk' },
      after: { output_id: 'hp' },
    })
    expect(gain).toMatchObject({
      ok: true,
      dry_run: true,
      before: { gain: 20, device_id: 'mic' },
      after: { gain: 55, device_id: 'mic' },
    })
    expect(app.dry_run).toBe(true)
    expect(fake.writes()).toEqual([])
    expect(fake.volume).toBe(40)
    expect(fake.outputId).toBe('spk')
    expect(fake.gain).toBe(20)
  })

  it('per-app audio returns E_UNSUPPORTED', async () => {
    let calls = 0
    const port: AudioPort = {
      async call() {
        calls += 1
        throw new Error('per-app audio must not touch the helper')
      },
    }
    const app = createAudioTools(port, 'darwin').find((item) => item.id === 'native.audio.app_volume')
    if (!app) throw new Error('missing app volume')
    for (const appName of ['Spotify', 'Safari', 'Zoom']) {
      const result = await app.run({ app: appName, action: 'set', level: 15 }, live(`app-${appName}`))
      expectResult(result)
      expect(result.ok).toBe(false)
      expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: PER_APP_AUDIO_EXPLANATION })
      expect(JSON.stringify(result)).not.toContain(appName)
    }
    const listed = await app.run({ app: 'Music', action: 'list' }, live('app-list'))
    const muted = await app.run({ app: 'Music', action: 'mute' }, live('app-mute'))
    const bare = await app.run(
      { app: 'Music', action: 'mute' },
      { dryRun: false, idempotencyKey: undefined, signal: undefined },
    )
    expect(listed.error?.explanation).toBe(PER_APP_AUDIO_EXPLANATION)
    expect(muted.error?.explanation).toBe(PER_APP_AUDIO_EXPLANATION)
    expect(bare.error?.explanation).toBe(PER_APP_AUDIO_EXPLANATION)
    expect(calls).toBe(0)
  })

  it('mic gain changes are verified by read-back', async () => {
    const { fake, tool } = harness()
    const result = await tool('native.audio.set_input_gain').run({ action: 'set', gain: 55 }, live('gain-1'))
    expectResult(result)
    expect(result.ok).toBe(true)
    expect(result.before).toEqual({ gain: 20, device_id: 'mic' })
    expect(result.after).toEqual({ gain: 55, device_id: 'mic' })
    expect(result.undo_handle).toBe('gain:20:mic')
    expect(fake.calls.filter((method) => method === 'audio.read_input_gain')).toHaveLength(2)
    expect(fake.writes()).toEqual(['audio.write_input_gain'])
    expect(fake.gain).toBe(55)
  })

  it('set_volume returns E_DENIED when the helper refuses', async () => {
    const fake = new FakeAudio()
    fake.failWrite = 'E_DENIED'
    fake.explanation = 'denied sk-shouldnotleakXXXX'
    const { tool } = harness(fake)
    const result = await tool('native.audio.set_volume').run({ action: 'set', level: 10 }, live('denied'))
    expectResult(result)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.before).toEqual({ volume: 40, muted: false })
    expect(result.after).toBeNull()
    expect(fake.volume).toBe(40)
    expect(JSON.stringify(result)).not.toContain('sk-shouldnotleak')
  })

  it('set_route returns E_TIMEOUT when the helper does not respond', async () => {
    const fake = new FakeAudio()
    fake.failRead = 'E_TIMEOUT'
    const { tool } = harness(fake)
    const result = await tool('native.audio.set_route').run(
      { action: 'set', role: 'output', device_id: 'hp' },
      live('timeout'),
    )
    expectResult(result)
    expect(result.error?.code).toBe('E_TIMEOUT')
    expect(fake.writes()).toEqual([])
    expect(fake.outputId).toBe('spk')
  })

  it('set_input_gain returns E_PARTIAL when read-back does not match', async () => {
    const fake = new FakeAudio()
    fake.gainLie = 10
    const { tool } = harness(fake)
    const result = await tool('native.audio.set_input_gain').run({ action: 'set', gain: 55 }, live('lie'))
    expectResult(result)
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({
      code: 'E_PARTIAL',
      explanation: 'input gain read-back does not match the requested level',
    })
    expect(result.before).toEqual({ gain: 20, device_id: 'mic' })
    expect(result.after).toEqual({ gain: 10, device_id: 'mic' })
    expect(result.undo_handle).toBe('gain:20:mic')
    expect(fake.calls.filter((method) => method === 'audio.read_input_gain')).toHaveLength(2)
  })

  it('set_volume applies mute, step, and undo without a second write on replay', async () => {
    const { fake, tool } = harness()
    const volume = tool('native.audio.set_volume')
    const turned = await volume.run({ action: 'step', step: 10 }, live('step'))
    expectResult(turned)
    expect(turned.after).toEqual({ volume: 50, muted: false })
    fake.volume = 95
    const clamped = await volume.run({ action: 'step', step: 10 }, live('clamp'))
    expect(clamped.after).toEqual({ volume: 100, muted: false })
    const muted = await volume.run({ action: 'toggle' }, live('mute'))
    expect(muted.before).toEqual({ volume: 100, muted: false })
    expect(muted.after).toEqual({ volume: 100, muted: true })
    expect(muted.undo_handle).toBe('out:100:0')
    const undone = await volume.run({ action: 'undo', undo_handle: muted.undo_handle }, live('undo'))
    expect(undone.after).toEqual({ volume: 100, muted: false })
    expect(fake.muted).toBe(false)
    const writes = fake.writes().length
    const replay = await volume.run({ action: 'undo', undo_handle: 'out:100:0' }, live('undo'))
    expect(replay).toEqual(undone)
    expect(fake.writes()).toHaveLength(writes)
    const conflict = await volume.run({ action: 'mute' }, live('undo'))
    expect(conflict.error?.code).toBe('E_DENIED')
  })

  it('set_route switches the output device and lists it first', async () => {
    const { fake, tool } = harness()
    const route = tool('native.audio.set_route')
    const listed = await route.run({ action: 'list' }, live('list'))
    expectResult(listed)
    expect(listed.after).toMatchObject({ output_id: 'spk' })
    const switched = await route.run({ action: 'set', role: 'output', device_id: 'hp' }, live('route'))
    expectResult(switched)
    expect(switched.after).toMatchObject({ output_id: 'hp' })
    expect(switched.undo_handle).toBe('route:output:spk')
    expect(fake.outputId).toBe('hp')
    expect(fake.calls.filter((method) => method === 'audio.list_devices')).toHaveLength(3)
    expect(fake.calls.filter((method) => method === 'audio.set_route')).toEqual(['audio.set_route'])
    const missing = await route.run({ action: 'set', role: 'input', device_id: 'no-such' }, live('missing'))
    expect(missing.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'that audio device is not connected' })
    expect(fake.inputId).toBe('mic')
    expect(fake.calls.filter((method) => method === 'audio.set_route')).toEqual(['audio.set_route'])
  })

  it('noise suppression is refused without a write', async () => {
    const { fake, tool } = harness()
    const result = await tool('native.audio.set_input_gain').run(
      { action: 'set', gain: 80, noise_suppression: true },
      live('ns'),
    )
    expectResult(result)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('not scriptable')
    expect(fake.calls).toEqual([])
    expect(fake.gain).toBe(20)
  })

  it('no audio argument lowers the tier', async () => {
    const { fake, tool } = harness()
    const volume = tool('native.audio.set_volume')
    const result = await volume.run({ action: 'set', level: 10, tier: 0 }, live('tier'))
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'arguments do not match the schema' })
    expect(volume.tier).toBe(1)
    expect(fake.calls).toEqual([])
    const secret = await tool('native.audio.set_route').run(
      { action: 'set', role: 'output', device_id: 'sk-shouldnotleakXXXX' },
      live('secret'),
    )
    expect(secret.error?.code).toBe('E_UNSUPPORTED')
    expect(JSON.stringify(secret)).not.toContain('sk-shouldnotleak')
  })

  it('an aborted call and a missing helper do not open a device', async () => {
    // No helper configured, whatever the ambient env says (the Linux container exports one).
    vi.stubEnv('OMNIS_NATIVE_HELPER', undefined)
    vi.stubEnv('OMNIS_MACOS_HELPER', undefined)
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    const { fake, tool } = harness()
    const aborted = await tool('native.audio.set_volume').run(
      { action: 'set', level: 10 },
      { dryRun: false, idempotencyKey: 'abort', signal: AbortSignal.abort() },
    )
    expect(aborted.error?.code).toBe('E_TIMEOUT')
    expect(fake.calls).toEqual([])

    const previous = process.env.OMNIS_MACOS_HELPER
    delete process.env.OMNIS_MACOS_HELPER
    try {
      const tools: { id: string; run: (args: unknown, ctx: { dryRun: boolean; idempotencyKey: string | undefined; signal: AbortSignal | undefined }) => Promise<NativeOsToolResult> }[] = []
      const server: NativeOsServer = {
        add(toolItem) {
          tools.push(toolItem)
        },
      }
      register(server)
      const volume = tools.find((item) => item.id === 'native.audio.set_volume')
      if (!volume) throw new Error('missing volume')
      const result = await volume.run({ action: 'set', level: 10 }, live('unbound'))
      expect(result.error).toEqual({
        code: 'E_UNSUPPORTED',
        explanation: 'the native helper binary is not configured',
      })
    } finally {
      if (previous === undefined) delete process.env.OMNIS_MACOS_HELPER
      else process.env.OMNIS_MACOS_HELPER = previous
    }
  })
})
