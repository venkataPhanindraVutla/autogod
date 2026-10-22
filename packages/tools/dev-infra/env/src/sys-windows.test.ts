import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createId, type Grant, type ToolContext } from '@omnis/shared'
import { testGrant } from '@omnis/shared/testing/grant'
import type { HelperCall } from '@omnis/shared/platform'
import { afterEach, describe, expect, it } from 'vitest'
import { isPathName, isWindowsPathEntry, toolsWith, type CommandRunner } from './index.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t401-env-')))
  dirs.push(dir)
  return dir
}

const ctx = (dryRun: boolean, dir: string, grant: Partial<Grant> = {}): ToolContext => ({
  dryRun,
  idempotencyKey: createId('env'),
  signal: undefined,
  grant: testGrant({ roots: [dir], ...grant }),
})
/** A click that covered the machine-scope elevation, declared as path_outside_root. */
const ELEVATED: Partial<Grant> = { tier: 3, triggers: ['path_outside_root'], method: 'click' }

function recorder(exitCode = 0): { commands: string[]; runner: CommandRunner } {
  const commands: string[] = []
  const runner: CommandRunner = async (args) => {
    commands.push(args.command)
    return {
      ok: true,
      dry_run: false,
      before: null,
      after: { stdout: 'log-not-for-the-result', stderr: '', exit_code: exitCode },
      undo_handle: null,
      undo_unavailable_reason: 'a shell command has no general undo',
    }
  }
  return { commands, runner }
}

describe('dev.sys.install on Windows (winget, tier 2 for user scope, tier 3 for machine scope)', () => {
  const base = (dir: string) => ({ cwd: dir, timeout_ms: 1000 })

  it('a user-scope install is tier 2, uses exact ids, runs non-interactively and journals for undo', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'win32')
    const request = { action: 'install', manager: 'winget', packages: ['Microsoft.PowerShell', 'Git.Git'], ...base(dir), journal_dir: path.join(dir, 'journal') }
    const installed = await tools.sys.run(request, ctx(false, dir))
    expect(installed.ok).toBe(true)
    expect(installed.before).toMatchObject({ tier: 2, manager: 'winget', scope: 'user', elevation: 'none' })
    expect(installed.undo_handle).toMatch(/^sys:/)
    expect(fake.commands).toEqual([
      "'winget' 'install' '--id' 'Microsoft.PowerShell' '-e' '--silent' '--accept-package-agreements' '--accept-source-agreements' '--scope' 'user' '--disable-interactivity' && 'winget' 'install' '--id' 'Git.Git' '-e' '--silent' '--accept-package-agreements' '--accept-source-agreements' '--scope' 'user' '--disable-interactivity'",
    ])
    expect(JSON.stringify(installed)).not.toContain('log-not-for-the-result')

    const undone = await tools.sys.run({ action: 'undo', manager: 'winget', undo_handle: installed.undo_handle, ...base(dir), journal_dir: path.join(dir, 'journal') }, ctx(false, dir))
    expect(undone.ok).toBe(true)
    expect(fake.commands[1]).toContain("'uninstall' '--id' 'Microsoft.PowerShell' '-e' '--silent' '--scope' 'user'")
  })

  it('a machine-scope install is tier 3: the live call is refused without confirmation, and runs with it', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'win32')
    const request = { action: 'install', manager: 'winget', packages: ['Docker.DockerDesktop'], scope: 'machine', ...base(dir), journal_dir: path.join(dir, 'journal') }
    const refused = await tools.sys.run(request, ctx(false, dir, { tier: 2, triggers: [], method: 'notify' }))
    expect(refused.ok).toBe(false)
    expect(refused.error).toMatchObject({ code: 'E_DENIED', required_tier: 3, required_triggers: ['path_outside_root'] })
    const voice = await tools.sys.run(request, ctx(false, dir, { ...ELEVATED, method: 'voice' }))
    expect(voice.error?.code).toBe('E_DENIED')
    expect(fake.commands).toEqual([])
    const confirmed = await tools.sys.run(request, ctx(false, dir, ELEVATED))
    expect(confirmed.ok).toBe(true)
    expect(confirmed.before).toMatchObject({ tier: 3, scope: 'machine', elevation: 'uac' })
    expect(fake.commands[0]).toContain("'--scope' 'machine'")
    // Undo of a machine install is a machine uninstall, so it needs the same confirmation.
    const undoRequest = { action: 'undo', manager: 'winget', undo_handle: confirmed.undo_handle, ...base(dir), journal_dir: path.join(dir, 'journal') }
    expect((await tools.sys.run(undoRequest, ctx(false, dir, { tier: 2, triggers: [], method: 'notify' }))).error?.code).toBe('E_DENIED')
    expect((await tools.sys.run(undoRequest, ctx(false, dir, ELEVATED))).ok).toBe(true)
  })

  it('query reads with winget list, and a missing package is a result, not an error', async () => {
    const dir = await scratch()
    const found = recorder(0)
    const hit = await toolsWith(found.runner, 'win32').sys.run({ action: 'query', manager: 'winget', packages: ['Git.Git'], ...base(dir) }, ctx(false, dir))
    expect(hit.after).toMatchObject({ found: true })
    expect(found.commands[0]).toBe("'winget' 'list' '--id' 'Git.Git' '-e' '--accept-source-agreements' '--disable-interactivity'")
    const absent = await toolsWith(recorder(1).runner, 'win32').sys.run({ action: 'query', manager: 'winget', packages: ['No.Such'], ...base(dir) }, ctx(false, dir))
    expect(absent.after).toMatchObject({ found: false })
  })

  it('the dry run reports the tier and runs nothing', async () => {
    const dir = await scratch()
    const fake = recorder()
    const preview = await toolsWith(fake.runner, 'win32').sys.run(
      { action: 'install', manager: 'winget', packages: ['Git.Git'], scope: 'machine', ...base(dir) },
      ctx(true, dir, { tier: 0, triggers: [], method: 'auto' }),
    )
    expect(preview.ok).toBe(true)
    expect(preview.required_tier).toBe(3)
    expect(preview.required_triggers).toEqual(['path_outside_root'])
    expect(preview.after).toMatchObject({ tier: 3, elevation: 'uac' })
    expect(fake.commands).toEqual([])
  })

  it('a failed install is not reported as done, and no journal handle is issued', async () => {
    const dir = await scratch()
    const tools = toolsWith(recorder(1).runner, 'win32')
    const result = await tools.sys.run({ action: 'install', manager: 'winget', packages: ['Git.Git'], ...base(dir), journal_dir: path.join(dir, 'journal') }, ctx(false, dir))
    expect(result.ok).toBe(false)
    expect(result.undo_handle).toBeNull()
  })

  it('other managers say why: choco, homebrew, apt', async () => {
    const dir = await scratch()
    const tools = toolsWith(recorder().runner, 'win32')
    for (const manager of ['choco', 'homebrew', 'apt', 'dnf']) {
      const result = await tools.sys.run({ action: 'query', manager, packages: ['x'], ...base(dir) }, ctx(false, dir))
      expect(result.error?.code, manager).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation, manager).toBeTruthy()
    }
    const choco = await tools.sys.run({ action: 'query', manager: 'choco', packages: ['x'], ...base(dir) }, ctx(false, dir))
    expect(choco.error?.explanation).toContain('winget')
  })

  it('winget is E_UNSUPPORTED on macOS and Linux', async () => {
    const dir = await scratch()
    for (const os of ['darwin', 'linux'] as const) {
      const result = await toolsWith(recorder().runner, os).sys.run({ action: 'query', manager: 'winget', packages: ['Git.Git'], ...base(dir) }, ctx(false, dir))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
    }
  })
})

/** The helper's env.user.read and env.user.write over an in-memory HKCU\Environment. */
function fakeRegistry(initial: Record<string, { value: string; kind: 'string' | 'expandable' }>): HelperCall & { calls: Array<{ method: string; params: Record<string, string> }>; store: Map<string, { value: string; kind: string }> } {
  const store = new Map(Object.entries(initial))
  const calls: Array<{ method: string; params: Record<string, string> }> = []
  const call: HelperCall = async (method, params) => {
    calls.push({ method, params })
    if (method === 'env.user.read') {
      if (params.name === undefined) return { ok: true, after: { names: [...store.keys()] } }
      const found = store.get(params.name)
      return { ok: true, after: { name: params.name, exists: found !== undefined, kind: found?.kind ?? null, value: found?.value ?? null } }
    }
    if (method === 'env.user.write') {
      if (params.delete === 'true') store.delete(params.name as string)
      else store.set(params.name as string, { value: params.value as string, kind: params.kind ?? 'string' })
      return { ok: true, after: { name: params.name, exists: store.has(params.name as string) } }
    }
    return { ok: false, failure: { code: 'E_UNSUPPORTED', explanation: 'unknown method' } }
  }
  return Object.assign(call, { calls, store })
}

describe('dev.env.set target registry on Windows (HKCU\\Environment through the helper)', () => {
  const base = (dir: string) => ({ target: 'registry' as const, journal_dir: path.join(dir, 'journal') })

  it('validates folder entries and PATH names', () => {
    expect(isWindowsPathEntry('C:\\tools\\bin')).toBe(true)
    for (const bad of ['tools', '/usr/bin', 'C:\\a;C:\\b', 'C:\\a\\..\\b', '"C:\\a"', 'C:\\a\n']) expect(isWindowsPathEntry(bad), bad).toBe(false)
    expect(isPathName('Path')).toBe(true)
    expect(isPathName('GOPATH')).toBe(true)
    expect(isPathName('EDITOR')).toBe(false)
  })

  it('set writes through the helper, keeps a 0600 backup, and undo restores the previous value', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({ EDITOR: { value: 'notepad', kind: 'string' } })
    const tools = toolsWith(recorder().runner, 'win32', registry)
    const set = await tools.envSet.run({ action: 'set', key: 'EDITOR', value: 'code', ...base(dir) }, ctx(false, dir))
    expect(set.ok).toBe(true)
    expect(set.undo_handle).toMatch(/^env:/)
    expect(registry.store.get('EDITOR')).toEqual({ value: 'code', kind: 'string' })
    // The result names keys, not values.
    expect(JSON.stringify(set)).not.toContain('notepad')
    const handle = (set.undo_handle as string).slice(4)
    const backupFile = path.join(dir, 'journal', handle, 'registry.json')
    expect(JSON.parse(await readFile(backupFile, 'utf8'))).toMatchObject({ name: 'EDITOR', existed: true, value: 'notepad' })
    const undone = await tools.envSet.run({ action: 'undo', undo_handle: set.undo_handle, ...base(dir) }, ctx(false, dir))
    expect(undone.ok).toBe(true)
    expect(registry.store.get('EDITOR')).toEqual({ value: 'notepad', kind: 'string' })
  })

  it('undo of a new variable deletes it', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({})
    const tools = toolsWith(recorder().runner, 'win32', registry)
    const set = await tools.envSet.run({ action: 'set', key: 'FOO', value: 'bar', ...base(dir) }, ctx(false, dir))
    expect(registry.store.has('FOO')).toBe(true)
    await tools.envSet.run({ action: 'undo', undo_handle: set.undo_handle, ...base(dir) }, ctx(false, dir))
    expect(registry.store.has('FOO')).toBe(false)
  })

  it('append prepends a folder to the user Path, keeping its expandable kind, once', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({ Path: { value: '%USERPROFILE%\\bin;C:\\Python', kind: 'expandable' } })
    const tools = toolsWith(recorder().runner, 'win32', registry)
    const first = await tools.envSet.run({ action: 'append', key: 'Path', value: 'C:\\tools\\bin', ...base(dir) }, ctx(false, dir))
    expect(first.ok).toBe(true)
    expect(registry.store.get('Path')).toEqual({ value: 'C:\\tools\\bin;%USERPROFILE%\\bin;C:\\Python', kind: 'expandable' })
    const again = await tools.envSet.run({ action: 'append', key: 'Path', value: 'c:\\TOOLS\\bin', ...base(dir) }, ctx(false, dir))
    expect(again.ok).toBe(true)
    expect(again.undo_handle).toBeNull()
    expect(registry.calls.filter((call) => call.method === 'env.user.write')).toHaveLength(1)
  })

  it('PATH cannot be replaced or cleared, and an append needs a real folder', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({ Path: { value: 'C:\\a', kind: 'expandable' } })
    const tools = toolsWith(recorder().runner, 'win32', registry)
    expect((await tools.envSet.run({ action: 'set', key: 'Path', value: 'C:\\x', ...base(dir) }, ctx(false, dir))).error?.code).toBe('E_DENIED')
    expect((await tools.envSet.run({ action: 'clear', key: 'PATH', ...base(dir) }, ctx(false, dir))).error?.code).toBe('E_DENIED')
    expect((await tools.envSet.run({ action: 'append', key: 'Path', value: 'relative\\dir', ...base(dir) }, ctx(false, dir))).error?.code).toBe('E_DENIED')
    expect((await tools.envSet.run({ action: 'append', key: 'EDITOR', value: 'C:\\x', ...base(dir) }, ctx(false, dir))).error?.code).toBe('E_UNSUPPORTED')
    expect(registry.calls.filter((call) => call.method === 'env.user.write')).toEqual([])
  })

  it('a dry run writes nothing and creates no journal', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({})
    const tools = toolsWith(recorder().runner, 'win32', registry)
    const preview = await tools.envSet.run({ action: 'set', key: 'FOO', value: 'bar', ...base(dir) }, ctx(true, dir))
    expect(preview.ok).toBe(true)
    expect(registry.store.size).toBe(0)
    expect(await readdir(dir)).toEqual([])
  })

  it('clear removes a variable, and inspect lists names, and PATH entries but never other values', async () => {
    const dir = await scratch()
    const registry = fakeRegistry({ TOKEN: { value: 'sk-secret', kind: 'string' }, Path: { value: 'C:\\a;C:\\b', kind: 'expandable' } })
    const tools = toolsWith(recorder().runner, 'win32', registry)
    const names = await tools.envSet.run({ action: 'inspect', ...base(dir) }, ctx(false, dir))
    expect(names.after).toMatchObject({ keys: ['Path', 'TOKEN'] })
    const secret = await tools.envSet.run({ action: 'inspect', key: 'TOKEN', ...base(dir) }, ctx(false, dir))
    expect(secret.after).toMatchObject({ exists: true })
    expect(JSON.stringify(secret)).not.toContain('sk-secret')
    const path1 = await tools.envSet.run({ action: 'inspect', key: 'Path', ...base(dir) }, ctx(false, dir))
    expect(path1.after).toMatchObject({ entries: ['C:\\a', 'C:\\b'] })
    const cleared = await tools.envSet.run({ action: 'clear', key: 'TOKEN', ...base(dir) }, ctx(false, dir))
    expect(cleared.ok).toBe(true)
    expect(registry.store.has('TOKEN')).toBe(false)
  })

  it('a helper failure is reported, and without a helper or off Windows it is E_UNSUPPORTED', async () => {
    const dir = await scratch()
    const failing: HelperCall = async (method) =>
      method === 'env.user.read'
        ? { ok: true, after: { exists: false, kind: null, value: null } }
        : { ok: false, failure: { code: 'E_DENIED', explanation: 'the registry refused the write' } }
    const denied = await toolsWith(recorder().runner, 'win32', failing).envSet.run({ action: 'set', key: 'FOO', value: 'x', ...base(dir) }, ctx(false, dir))
    expect(denied.error).toEqual({ code: 'E_DENIED', explanation: 'the registry refused the write' })
    const previous = { native: process.env.OMNIS_NATIVE_HELPER, legacy: process.env.OMNIS_MACOS_HELPER }
    delete process.env.OMNIS_NATIVE_HELPER
    delete process.env.OMNIS_MACOS_HELPER
    try {
      const none = await toolsWith(recorder().runner, 'win32').envSet.run({ action: 'inspect', ...base(dir) }, ctx(false, dir))
      expect(none.error?.explanation).toContain('OMNIS_NATIVE_HELPER')
    } finally {
      if (previous.native !== undefined) process.env.OMNIS_NATIVE_HELPER = previous.native
      if (previous.legacy !== undefined) process.env.OMNIS_MACOS_HELPER = previous.legacy
    }
    for (const os of ['darwin', 'linux'] as const) {
      const result = await toolsWith(recorder().runner, os, failing).envSet.run({ action: 'inspect', ...base(dir) }, ctx(false, dir))
      expect(result.error?.code).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation).toContain('Windows')
    }
  })
})
