import { describe, expect, it } from 'vitest'
import { systemIde, type SpawnIde } from './ide-launcher.js'

function recorder(result: { started: boolean; exitCode: number | null } | ((command: string, args: readonly string[]) => { started: boolean; exitCode: number | null })) {
  const calls: Array<{ command: string; args: readonly string[]; detached: boolean }> = []
  const spawn: SpawnIde = async (command, args, options) => {
    calls.push({ command, args, detached: options.detached })
    return typeof result === 'function' ? result(command, args) : result
  }
  return { calls, spawn }
}

const open = (launcher: ReturnType<typeof systemIde>, editor: 'code' | 'idea', project = '/work/proj') => launcher.open({ editor, project, signal: undefined })

describe('dev.ide.open system launcher (T-406 gap)', () => {
  it('macOS tries IntelliJ Ultimate, then Community, by bundle id, and says when neither is installed', async () => {
    const info = { os: 'darwin', arch: 'arm64', env: {} } as never
    const ce = recorder((_command, args) => ({ started: true, exitCode: args[1] === 'com.jetbrains.intellij.ce' ? 0 : 1 }))
    expect(await open(systemIde({ info, spawn: ce.spawn }), 'idea')).toEqual({ ok: true, session: null })
    expect(ce.calls.map((call) => call.args[1])).toEqual(['com.jetbrains.intellij', 'com.jetbrains.intellij.ce'])
    const none = recorder({ started: true, exitCode: 1 })
    expect(await open(systemIde({ info, spawn: none.spawn }), 'code')).toEqual({ ok: false, code: 'E_UNSUPPORTED', explanation: 'VS Code is not installed' })
  })

  it('Linux starts the editor from PATH, detached, with the project as its only argument', async () => {
    const info = { os: 'linux', arch: 'x64', env: { PATH: '/usr/bin:/snap/bin' } } as never
    const ran = recorder({ started: true, exitCode: null })
    const exists = (file: string) => file === '/snap/bin/intellij-idea-community'
    const launcher = systemIde({ info, spawn: ran.spawn, exists })
    expect(await open(launcher, 'idea')).toEqual({ ok: true, session: null })
    expect(ran.calls).toEqual([{ command: '/snap/bin/intellij-idea-community', args: ['/work/proj'], detached: true }])
    expect(await open(launcher, 'code')).toEqual({ ok: false, code: 'E_UNSUPPORTED', explanation: 'VS Code is not installed' })
  })

  it('Windows runs Code.exe beside the bin shim, never the .cmd, and reports a start failure', async () => {
    const env = { PATH: '', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', PATHEXT: '.EXE;.CMD' }
    const info = { os: 'win32', arch: 'x64', env } as never
    const ran = recorder({ started: true, exitCode: null })
    const exe = 'C:\\Users\\a\\AppData\\Local\\Programs\\Microsoft VS Code\\Code.exe'
    const launcher = systemIde({ info, spawn: ran.spawn, exists: (file) => file === exe })
    expect(await open(launcher, 'code', 'C:\\work\\proj')).toEqual({ ok: true, session: null })
    expect(ran.calls).toEqual([{ command: exe, args: ['C:\\work\\proj'], detached: true }])
    const failing = systemIde({ info, spawn: recorder({ started: false, exitCode: null }).spawn, exists: (file) => file === exe })
    expect(await open(failing, 'code')).toEqual({ ok: false, code: 'E_UNSUPPORTED', explanation: 'VS Code could not be started' })
  })

  it('an editor window is never closed by the tool', async () => {
    expect(await systemIde().close('x', undefined)).toMatchObject({ ok: false, code: 'E_UNSUPPORTED' })
  })
})
