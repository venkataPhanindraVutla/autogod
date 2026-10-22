import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createId, type ToolContext } from '@omnis/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { executeEnv, isPathEntry, toolsWith, type CommandRunner } from './index.js'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function scratch(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'omnis-t411-env-')))
  dirs.push(dir)
  return dir
}

const ctx = (dryRun: boolean): ToolContext => ({ dryRun, idempotencyKey: createId('env'), signal: undefined })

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

const TIER3 = { allowed_tier: 3 as const, triggers: [] }

describe('dev.sys.install on Linux (apt-get and dnf through pkexec, tier 3)', () => {
  const base = (dir: string) => ({ cwd: dir, roots: [dir], timeout_ms: 1000 })

  it('an install is tier 3: the dry run reports it, the live run without confirmation does not run', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'linux')
    const request = { action: 'install', manager: 'apt', packages: ['redis-server'], ...base(dir), journal_dir: path.join(dir, 'journal') }
    // As for curl-pipe-to-shell, a tier-3 preview without the caller's confirmation reports the tier and runs nothing.
    const preview = await tools.sys.run(request, ctx(true))
    expect(preview.ok).toBe(false)
    expect(preview.before).toMatchObject({ tier: 3, manager: 'apt', elevation: 'pkexec' })
    const confirmedPreview = await tools.sys.run({ ...request, policy: TIER3 }, ctx(true))
    expect(confirmedPreview.ok).toBe(true)
    expect(confirmedPreview.after).toMatchObject({ tier: 3, manager: 'apt', elevation: 'pkexec' })
    const refused = await tools.sys.run(request, ctx(false))
    expect(refused.ok).toBe(false)
    expect(refused.error?.code).toBe('E_DENIED')
    expect(refused.error?.explanation).toContain('tier 3')
    const lowered = await tools.sys.run({ ...request, policy: { allowed_tier: 2, triggers: [] } }, ctx(false))
    expect(lowered.error?.code).toBe('E_DENIED')
    expect(fake.commands).toEqual([])
  })

  it('apt: pkexec apt-get with a quoted argv, non-interactive, and a journal handle for undo', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'linux')
    const request = { action: 'install', manager: 'apt', packages: ['redis-server', 'jq'], ...base(dir), journal_dir: path.join(dir, 'journal'), policy: TIER3 }
    const installed = await tools.sys.run(request, ctx(false))
    expect(installed.ok).toBe(true)
    expect(installed.undo_handle).toMatch(/^sys:/)
    expect(JSON.stringify(installed)).not.toContain('log-not-for-the-result')
    expect(fake.commands[0]).toBe("'pkexec' 'env' 'DEBIAN_FRONTEND=noninteractive' 'apt-get' 'install' '-y' 'redis-server' 'jq'")
    const undone = await tools.sys.run({ action: 'undo', manager: 'apt', undo_handle: installed.undo_handle, ...base(dir), journal_dir: path.join(dir, 'journal'), policy: TIER3 }, ctx(false))
    expect(undone.ok).toBe(true)
    expect(fake.commands[1]).toBe("'pkexec' 'env' 'DEBIAN_FRONTEND=noninteractive' 'apt-get' 'remove' '-y' 'redis-server' 'jq'")
  })

  it('dnf: install, upgrade and remove map to dnf verbs', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'linux')
    for (const action of ['upgrade', 'uninstall'] as const) {
      const result = await tools.sys.run({ action, manager: 'dnf', packages: ['jq'], ...base(dir), policy: TIER3 }, ctx(false))
      expect(result.ok, action).toBe(true)
    }
    expect(fake.commands).toEqual(["'pkexec' 'dnf' 'upgrade' '-y' 'jq'", "'pkexec' 'dnf' 'remove' '-y' 'jq'"])
  })

  it('a query reads with dpkg or rpm, needs no root and stays tier 2', async () => {
    const dir = await scratch()
    const fake = recorder(1)
    const tools = toolsWith(fake.runner, 'linux')
    const apt = await tools.sys.run({ action: 'query', manager: 'apt', packages: ['jq'], ...base(dir) }, ctx(false))
    expect(apt.ok).toBe(true)
    expect(apt.after).toMatchObject({ tier: 2, found: false, elevation: 'none' })
    const dnf = await tools.sys.run({ action: 'query', manager: 'dnf', packages: ['jq'], ...base(dir) }, ctx(false))
    expect(dnf.ok).toBe(true)
    expect(fake.commands).toEqual(["'dpkg' '-s' 'jq'", "'rpm' '-q' 'jq'"])
  })

  it('a package name cannot become a flag or shell text', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'linux')
    for (const bad of ['-y', 'a;b', '$(id)', "x'y"]) {
      const result = await tools.sys.run({ action: 'install', manager: 'apt', packages: [bad], ...base(dir), journal_dir: path.join(dir, 'j'), policy: TIER3 }, ctx(false))
      expect(result.ok, bad).toBe(false)
    }
    expect(fake.commands).toEqual([])
  })

  it('homebrew, winget and choco are E_UNSUPPORTED on Linux with a reason', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner, 'linux')
    for (const manager of ['homebrew', 'winget', 'choco']) {
      const result = await tools.sys.run({ action: 'install', manager, packages: ['jq'], ...base(dir) }, ctx(false))
      expect(result.error?.code, manager).toBe('E_UNSUPPORTED')
      expect(result.error?.explanation, manager).toContain('Linux')
    }
    expect(fake.commands).toEqual([])
  })

  it('Windows has no system installer yet', async () => {
    const dir = await scratch()
    const result = await toolsWith(recorder().runner, 'win32').sys.run({ action: 'install', manager: 'winget', packages: ['jq'], ...base(dir) }, ctx(false))
    expect(result.error?.code).toBe('E_UNSUPPORTED')
  })
})

describe('dev.env.set PATH entries in bash and zsh profiles', () => {
  it('keep the / form on every OS; Windows also accepts a drive with forward slashes', () => {
    for (const os of ['darwin', 'linux', 'win32'] as const) {
      expect(isPathEntry('/usr/local/go/bin', os)).toBe(true)
      expect(isPathEntry('/c/tools/bin', os)).toBe(true)
      expect(isPathEntry('relative/bin', os)).toBe(false)
      expect(isPathEntry('/has space/bin', os)).toBe(false)
      expect(isPathEntry('/a;rm', os)).toBe(false)
    }
    expect(isPathEntry('C:/tools/bin', 'win32')).toBe(true)
    expect(isPathEntry('C:\\tools\\bin', 'win32')).toBe(false)
    expect(isPathEntry('C:/tools/bin', 'linux')).toBe(false)
  })

  it('appends to a .bashrc managed block, keeps the rest and undo restores the bytes', async () => {
    const dir = await scratch()
    const profile = path.join(dir, '.bashrc')
    const original = '# my rc\nalias ll="ls -l"\n'
    await writeFile(profile, original)
    const journal = path.join(dir, 'journal')
    const set = await executeEnv({ action: 'append', profile, key: 'PATH', value: '/opt/tools/bin', roots: [dir], journal_dir: journal }, ctx(false))
    expect(set.ok).toBe(true)
    const edited = await readFile(profile, 'utf8')
    expect(edited.startsWith(original)).toBe(true)
    expect(edited).toContain('export PATH="/opt/tools/bin:$PATH"')
    const undone = await executeEnv({ action: 'undo', profile, undo_handle: set.undo_handle, roots: [dir], journal_dir: journal }, ctx(false))
    expect(undone.ok).toBe(true)
    expect(await readFile(profile, 'utf8')).toBe(original)
  })
})
