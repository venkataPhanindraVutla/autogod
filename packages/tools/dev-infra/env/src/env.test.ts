import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { readdirSync, readFileSync } from 'node:fs'
import { ToolResultSchema } from '@omnis/capability-spec'
import { createId, type ToolContext } from '@omnis/shared'
import { executeShell } from '../../shell/src/index.js'
import { afterEach, describe, expect, it } from 'vitest'
import { commandRunner, envSetCapability, envSetTool, pkgCapability, pkgTool, runtimeCapability, runtimeTool, sysCapability, sysTool, toolsWith, type CommandRunner } from './index.js'
import { tapLogs } from './log.js'

const dirs: string[] = []

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'omnis-env-'))
  dirs.push(dir)
  return dir
}

function ctx(dryRun: boolean): ToolContext {
  return { dryRun, idempotencyKey: createId('env'), signal: undefined }
}

function recorder(stdout = ''): { commands: string[]; runner: CommandRunner } {
  const commands: string[] = []
  const runner: CommandRunner = async (args) => {
    commands.push(args.command)
    return {
      ok: true,
      dry_run: false,
      before: null,
      after: { stdout, stderr: '', exit_code: 0 },
      undo_handle: null,
      undo_unavailable_reason: 'a shell command has no general undo',
    }
  }
  return { commands, runner }
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('T-121 dev environment', () => {
  it('dev.env.set keeps the capability contract', () => {
    expect(envSetCapability.id).toBe('dev.env.set')
    expect(envSetCapability.tier).toBe(1)
    expect(envSetCapability.rungs).toEqual(['T0'])
    expect(envSetCapability.dry_run).toBe(true)
    expect(envSetCapability.idempotency_key).toBe('dev.env.set')
    expect(envSetCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(envSetTool.tier).toBe(1)
    expect(envSetTool.dry_run).toBe(true)
  })

  it('dev.env.runtime keeps the capability contract', () => {
    expect(runtimeCapability.id).toBe('dev.env.runtime')
    expect(runtimeCapability.tier).toBe(1)
    expect(runtimeCapability.rungs).toEqual(['T0'])
    expect(runtimeCapability.dry_run).toBe(true)
    expect(runtimeCapability.idempotency_key).toBe('dev.env.runtime')
    expect(runtimeCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(runtimeTool.dry_run).toBe(true)
  })

  it('dev.pkg.install keeps the capability contract', () => {
    expect(pkgCapability.id).toBe('dev.pkg.install')
    expect(pkgCapability.tier).toBe(1)
    expect(pkgCapability.rungs).toEqual(['T0'])
    expect(pkgCapability.dry_run).toBe(true)
    expect(pkgCapability.idempotency_key).toBe('dev.pkg.install')
    expect(pkgTool.dry_run).toBe(true)
  })

  it('dev.sys.install keeps the capability contract', () => {
    expect(sysCapability.id).toBe('dev.sys.install')
    expect(sysCapability.tier).toBe(2)
    expect(sysCapability.rungs).toEqual(['T0'])
    expect(sysCapability.dry_run).toBe(true)
    expect(sysCapability.idempotency_key).toBe('dev.sys.install')
    expect(sysCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(sysTool.tier).toBe(2)
  })

  it('reuses the dev shell executor and does not import the harness', () => {
    expect(commandRunner).toBe(executeShell)
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    const combined = sources.map((name) => readFileSync(path.join(import.meta.dirname, name), 'utf8')).join('\n')
    expect(combined).toContain('../../shell/src/index.js')
    expect(combined).not.toContain('@omnis/harness')
    expect(combined).not.toContain('openpty')
  })

  it('Profile edit is reversible', async () => {
    const dir = await scratch()
    const profile = path.join(dir, '.zshrc')
    const journal = path.join(dir, 'journal')
    const original = '# user\nexport EDITOR=vi\n'
    await writeFile(profile, original)
    const preview = await envSetTool.run(
      { action: 'append', profile, key: 'PATH', value: '/usr/local/go/bin', roots: [dir], journal_dir: journal },
      ctx(true),
    )
    expect(preview.dry_run).toBe(true)
    expect(preview.ok).toBe(true)
    expect(await readFile(profile, 'utf8')).toBe(original)
    const lines: string[] = []
    const stop = tapLogs((line) => lines.push(line))
    const secret = 'sk-abcdefghijklmnop'
    const set = await envSetTool.run(
      { action: 'set', profile, key: 'TOKEN', value: secret, roots: [dir], journal_dir: journal },
      ctx(false),
    )
    stop()
    expect(set.ok).toBe(true)
    expect(set.undo_handle).toMatch(/^env:/)
    expect(JSON.stringify(set)).not.toContain(secret)
    expect(lines.join('\n')).not.toContain(secret)
    const edited = await readFile(profile, 'utf8')
    expect(edited).toContain('# user')
    expect(edited).toContain('export EDITOR=vi')
    expect(edited).toContain(`export TOKEN='${secret}'`)
    expect(edited).toContain('# >>> omnis env >>>')
    const undone = await envSetTool.run(
      { action: 'undo', profile, undo_handle: set.undo_handle, roots: [dir], journal_dir: journal },
      ctx(false),
    )
    expect(undone.ok).toBe(true)
    expect(await readFile(profile, 'utf8')).toBe(original)
    ToolResultSchema.parse(set)
    ToolResultSchema.parse(undone)
  })

  it('dev.env.set returns E_UNSUPPORTED for an environment registry', async () => {
    const dir = await scratch()
    const result = await envSetTool.run(
      { action: 'inspect', target: 'registry', profile: path.join(dir, '.zshrc'), roots: [dir] },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('environment registries are not available in this build')
  })

  it('a profile outside the granted root is not written', async () => {
    const dir = await scratch()
    const root = path.join(dir, 'granted')
    const outside = path.join(dir, 'outside')
    await mkdir(root)
    await mkdir(outside)
    const profile = path.join(outside, '.zshrc')
    const result = await envSetTool.run(
      { action: 'set', profile, key: 'A', value: 'b', roots: [root], journal_dir: path.join(root, 'journal') },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.before).toMatchObject({ tier: 3 })
    await expect(readFile(profile, 'utf8')).rejects.toThrow()
  })

  it('dev.env.runtime returns E_UNSUPPORTED for nvm', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.runtime.run(
      { action: 'pin', manager: 'nvm', language: 'node', version: '20', cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('nvm')
    expect(fake.commands).toEqual([])
  })

  it('dev.env.runtime dry_run does not invoke the executor', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.runtime.run(
      {
        action: 'pin',
        manager: 'mise',
        language: 'python',
        version: '3.11',
        cwd: dir,
        roots: [dir],
        timeout_ms: 1000,
        journal_dir: path.join(dir, 'journal'),
      },
      ctx(true),
    )
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    expect(result.after).toMatchObject({ tier: 1, manager: 'mise' })
    expect(fake.commands).toEqual([])
  })

  it('dev.pkg.install returns E_UNSUPPORTED for gem', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.pkg.run(
      { action: 'install', manager: 'gem', packages: ['rails'], cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toContain('gem')
    expect(fake.commands).toEqual([])
  })

  it('pip without a virtualenv does not invoke the executor', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.pkg.run(
      { action: 'install', manager: 'pip', packages: ['numpy'], cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(fake.commands).toEqual([])
  })

  // Homebrew is the only system installer so far; apt, dnf and winget arrive with T-411 and T-401.
  it.skipIf(process.platform !== 'darwin')('system installs are tier 2', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.sys.run(
      { action: 'install', manager: 'homebrew', packages: ['postgresql'], cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(true),
    )
    expect(sysCapability.tier).toBe(2)
    expect(result.ok).toBe(true)
    expect(result.dry_run).toBe(true)
    expect(result.after).toMatchObject({ tier: 2, manager: 'homebrew', packages: ['postgresql'] })
    expect(fake.commands).toEqual([])
    const lowered = await tools.sys.run(
      {
        action: 'install',
        manager: 'homebrew',
        packages: ['postgresql'],
        cwd: dir,
        roots: [dir],
        timeout_ms: 1000,
        policy: { allowed_tier: 0, triggers: [] },
      },
      ctx(false),
    )
    expect(lowered.ok).toBe(false)
    expect(lowered.before).toMatchObject({ tier: 2 })
    expect(lowered.error?.explanation).toBe('allowed_tier cannot lower the capability tier')
    expect(fake.commands).toEqual([])
  })

  it('dev.sys.install returns E_UNSUPPORTED for apt on macOS', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const result = await tools.sys.run(
      { action: 'install', manager: 'apt', packages: ['redis'], cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(false),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('apt is not the macOS system package manager')
    expect(fake.commands).toEqual([])
  })

  it('curl-pipe-to-shell is tier 3', async () => {
    const dir = await scratch()
    const fake = recorder()
    const tools = toolsWith(fake.runner)
    const url = 'https://example.com/install.sh'
    const request = {
      action: 'install',
      manager: 'script',
      script_url: url,
      cwd: dir,
      roots: [dir],
      timeout_ms: 1000,
    }
    const preview = await tools.sys.run(request, ctx(true))
    const live = await tools.sys.run(request, ctx(false))
    expect(preview.ok).toBe(false)
    expect(preview.before).toMatchObject({ tier: 3, pipe_to_shell: true })
    expect(preview.error?.explanation).toBe('curl-pipe-to-shell is tier 3 and was not confirmed')
    expect(live.ok).toBe(false)
    expect(live.before).toMatchObject({ tier: 3, pipe_to_shell: true })
    expect(live.error?.code).toBe('E_DENIED')
    expect(fake.commands).toEqual([])
    expect(JSON.stringify(preview)).not.toContain(url)
    expect(JSON.stringify(live)).not.toContain(url)
    const confirmed = await tools.sys.run(
      { ...request, policy: { allowed_tier: 3, triggers: [] } },
      ctx(false),
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.after).toMatchObject({ tier: 3, pipe_to_shell: true })
    expect(confirmed.undo_handle).toBeNull()
    expect(fake.commands).toHaveLength(1)
    expect(fake.commands[0]).toContain('curl')
    expect(fake.commands[0]).toContain('| sh')
    expect(JSON.stringify(confirmed)).not.toContain(url)
    expect(JSON.stringify(confirmed)).not.toContain('stdout')
  })

  it.skipIf(process.platform !== 'darwin')('a homebrew install does not return executor output', async () => {
    const dir = await scratch()
    const marker = 'package-log-body-not-for-the-result'
    const fake = recorder(marker)
    const tools = toolsWith(fake.runner)
    const installed = await tools.sys.run(
      {
        action: 'install',
        manager: 'homebrew',
        packages: ['postgresql', 'redis'],
        cwd: dir,
        roots: [dir],
        timeout_ms: 1000,
        journal_dir: path.join(dir, 'journal'),
      },
      ctx(false),
    )
    expect(installed.ok).toBe(true)
    expect(installed.undo_handle).toMatch(/^sys:/)
    expect(JSON.stringify(installed)).not.toContain(marker)
    expect(fake.commands[0]).toContain('brew')
    expect(fake.commands[0]).toContain('install')
    expect(fake.commands[0]).not.toContain('curl')
    const undone = await tools.sys.run(
      {
        action: 'undo',
        manager: 'homebrew',
        cwd: dir,
        roots: [dir],
        timeout_ms: 1000,
        journal_dir: path.join(dir, 'journal'),
        undo_handle: installed.undo_handle,
      },
      ctx(false),
    )
    expect(undone.ok).toBe(true)
    expect(fake.commands[1]).toContain('uninstall')
    expect(fake.commands[1]).toContain('postgresql')
  })
})
