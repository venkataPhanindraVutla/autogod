import { describe, expect, it } from 'vitest'
import type { HelperCall } from '@omnis/shared/platform'
import { createMacOpener, createWindowsOpener, createXdgOpener, openerFor, type ExecFileLike } from './opener.js'
import { parseMeetingLink } from './links.js'
import { PortUnavailableError } from './ports.js'

interface Call {
  file: string
  args: readonly string[]
  env: NodeJS.ProcessEnv
}

function recording(error: (Error & { code?: string | number }) | null = null): { exec: ExecFileLike; calls: Call[] } {
  const calls: Call[] = []
  const exec: ExecFileLike = (file, args, options, callback) => {
    calls.push({ file, args, env: options.env })
    callback(error)
  }
  return { exec, calls }
}

const ZOOM = 'https://us02web.zoom.us/j/12345678901?pwd=Abc123'
const TEAMS = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0?context=x'

describe('Linux opener (xdg-open)', () => {
  it('opens zoommtg, msteams and https meeting URLs with xdg-open and an argv, never a shell', async () => {
    const { exec, calls } = recording()
    const opener = createXdgOpener({ exec, env: {} })
    for (const link of [ZOOM, TEAMS, 'https://meet.google.com/abc-defg-hij']) {
      await opener.open(parseMeetingLink(link)!.openUrl)
    }
    expect(calls.map((call) => call.file)).toEqual(['xdg-open', 'xdg-open', 'xdg-open'])
    expect(calls.map((call) => new URL(call.args[0]!).protocol)).toEqual(['zoommtg:', 'msteams:', 'https:'])
    expect(calls.every((call) => call.args.length === 1)).toBe(true)
  })

  it('passes the desktop session variables and nothing else from the environment', async () => {
    const { exec, calls } = recording()
    await createXdgOpener({
      exec,
      env: { DISPLAY: ':0', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', ANTHROPIC_API_KEY: 'sk-secret', HOME: '/home/a' },
    }).open('zoommtg://zoom.us/join?action=join&confno=123456789')
    const env = calls[0]!.env
    expect(env.DISPLAY).toBe(':0')
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus')
    expect(env.HOME).toBe('/home/a')
    expect(JSON.stringify(env)).not.toContain('sk-secret')
  })

  it('refuses any other scheme before starting a process', async () => {
    const { exec, calls } = recording()
    const opener = createXdgOpener({ exec, env: {} })
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ssh://host', 'http://zoom.us/j/1', 'not a url']) {
      await expect(opener.open(url), url).rejects.toBeInstanceOf(PortUnavailableError)
    }
    expect(calls).toEqual([])
  })

  it('a missing xdg-open and a missing handler are E_UNSUPPORTED reasons that never echo the link', async () => {
    const missing = Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })
    const noHandler = Object.assign(new Error('Command failed: xdg-open zoommtg://x?pwd=Secret99'), { code: 4 })
    const url = 'zoommtg://zoom.us/join?action=join&confno=123456789&pwd=Secret99'
    const first = await createXdgOpener({ exec: recording(missing).exec, env: {} }).open(url).catch((e: Error) => e)
    expect(first).toBeInstanceOf(PortUnavailableError)
    expect((first as Error).message).toContain('xdg-utils')
    const second = await createXdgOpener({ exec: recording(noHandler).exec, env: {} }).open(url).catch((e: Error) => e)
    expect(second).toBeInstanceOf(PortUnavailableError)
    expect((second as Error).message).toContain('no handler')
    expect((second as Error).message).not.toContain('Secret99')
  })

  it('openerFor picks the platform opener and says why Windows is unwired without a helper', async () => {
    expect(openerFor('linux')).toBeDefined()
    expect(openerFor('darwin')).toBeDefined()
    const unwired = await openerFor('win32', { helper: undefined }).open(ZOOM).catch((e: Error) => e)
    expect(unwired).toBeInstanceOf(PortUnavailableError)
    expect((unwired as Error).message).toContain('OMNIS_NATIVE_HELPER')
  })
})

describe('macOS opener (open)', () => {
  it('runs open with an argv for the three schemes and refuses the rest', async () => {
    const { exec, calls } = recording()
    const opener = createMacOpener({ exec })
    for (const link of [ZOOM, TEAMS]) await opener.open(parseMeetingLink(link)!.openUrl)
    expect(calls.map((c) => [c.file, c.args[0], new URL(c.args[1]!).protocol])).toEqual([
      ['open', '--', 'zoommtg:'],
      ['open', '--', 'msteams:'],
    ])
    await expect(opener.open('file:///etc/passwd')).rejects.toBeInstanceOf(PortUnavailableError)
    expect(calls).toHaveLength(2)
  })
})

describe('Windows opener (helper apps.open_url)', () => {
  const URL_ = 'zoommtg://zoom.us/join?action=join&confno=123456789&pwd=Secret99'

  it('sends the URL to apps.open_url and nothing else, and refuses other schemes before the helper', async () => {
    const calls: Array<{ method: string; params: Record<string, string> }> = []
    const call: HelperCall = async (method, params) => {
      calls.push({ method, params })
      return { ok: true, after: { opened: true } }
    }
    const opener = createWindowsOpener({ call })
    await opener.open(URL_)
    await opener.open(parseMeetingLink(TEAMS)!.openUrl)
    expect(calls.map((c) => c.method)).toEqual(['apps.open_url', 'apps.open_url'])
    expect(calls[0]!.params).toEqual({ url: URL_ })
    for (const bad of ['file:///C:/Windows/calc.exe', 'ms-settings:', 'not a url']) {
      await expect(opener.open(bad), bad).rejects.toBeInstanceOf(PortUnavailableError)
    }
    expect(calls).toHaveLength(2)
  })

  it('maps helper failures to reasons that never echo the link', async () => {
    for (const code of ['E_DENIED', 'E_UNSUPPORTED', 'E_TIMEOUT'] as const) {
      const call: HelperCall = async () => ({ ok: false, failure: { code, explanation: `failed for ${URL_}` } })
      const error = await createWindowsOpener({ call }).open(URL_).catch((e: Error) => e)
      expect(error).toBeInstanceOf(PortUnavailableError)
      expect((error as Error).message).not.toContain('Secret99')
    }
  })
})
