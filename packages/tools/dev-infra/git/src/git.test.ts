import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createLogger, type Grant, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { testGrant } from '../../../../shared/src/testing/grant.js'
import { cloneCapability, commitCapability, pushCapability, resolveCapability } from './capabilities.js'
import { executeClone } from './clone.js'
import { executeCommit } from './commit.js'
import { undoGit } from './journal.js'
import type { ToolResult } from '../../../../capability-spec/src/index.js'
import { executePush } from './push.js'
import {
  COMMIT_REJECTED,
  GIT_MISSING,
  KEY_REUSED,
  NOT_REPO,
  NO_IDENTITY,
  NO_MARKERS,
  SECRET_BLOCKED,
  TESTS_FAILED,
} from './result.js'
import { executeResolve } from './resolve.js'
import type { GitRemote, GitRemoteRequest } from './remote.js'
import { GIT_ENV, createShellRunner, type CommandRunner } from './runner.js'
import { parseClone, parseCommit, parsePush, parseResolve } from './schema.js'
import { createGitTools } from './tools.js'
import { PTY_TESTS, useHelperPty } from '../../shell/src/testing/helper-binary.js'

// T-127: the PTY comes from the compiled helper, not /usr/bin/python3.
// ADR-0010 §10: this suite compiles the Swift helper or drives the macOS-only dev shell, so it runs on macOS only.
beforeAll(async () => {
  if (!PTY_TESTS) return
  await useHelperPty()
}, 240_000)

const TOKEN = 'ghp_PlantedSecretValue123'
const CANARY = 'CANARY_BODY_SHOULD_NOT_LOG'
const dirs: string[] = []

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-git-'))
  dirs.push(dir)
  return dir
}

function gitDir(repo: string): void {
  mkdirSync(path.join(repo, '.git'), { recursive: true })
}

/** The grant the executor would give: the roots are every scratch directory this test made. */
function ctx(key?: string, dryRun = false, grant: Partial<Grant> = {}): ToolContext {
  return { dryRun, idempotencyKey: key, grant: testGrant({ roots: [...dirs], ...grant }), signal: undefined }
}

function blob(value: unknown): string {
  return JSON.stringify(value)
}

function tierOf(result: ToolResultBody): number {
  const before = result.before
  if (!before || typeof before !== 'object' || !('tier' in before) || typeof before.tier !== 'number') {
    throw new Error('missing tier')
  }
  return before.tier
}

function quiet(): CommandRunner {
  return {
    async run() {
      throw new Error('runner must not be called')
    },
  }
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe.skipIf(!PTY_TESTS)('T-122 contract', () => {
  it('declares tier, rungs, dry_run, and escalation', () => {
    expect(cloneCapability).toMatchObject({
      id: 'dev.git.clone',
      tier: 1,
      rungs: ['T0', 'T1'],
      dry_run: true,
      idempotency_key: 'dev.git.clone',
    })
    expect(commitCapability).toMatchObject({ id: 'dev.git.commit', tier: 1, rungs: ['T0'], dry_run: true })
    expect(pushCapability).toMatchObject({
      id: 'dev.git.push',
      tier: 2,
      rungs: ['T1'],
      dry_run: true,
      tier_escalation: [
        { trigger: 'git_force_push', raise_to: 3 },
        { trigger: 'path_outside_root', raise_to: 3 },
      ],
    })
    expect(resolveCapability).toMatchObject({ id: 'dev.git.resolve', tier: 1, rungs: ['T0'], dry_run: true })
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>
    }
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@omnis/capability-spec', '@omnis/shared'])
    for (const name of ['runner.ts', 'clone.ts', 'commit.ts', 'push.ts', 'resolve.ts', 'tools.ts', 'capabilities.ts']) {
      const text = readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')
      expect(text.includes('@omnis/harness')).toBe(false)
    }
    const runner = readFileSync(new URL('./runner.ts', import.meta.url), 'utf8')
    expect(runner.includes('executeShell')).toBe(true)
    expect(runner.includes('spawn(')).toBe(false)
  })
})

describe.skipIf(!PTY_TESTS)('dev.git.push', () => {
  it('Force push is tier 3', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const calls: GitRemoteRequest[] = []
    const remote: GitRemote = {
      async call(request) {
        calls.push(request)
        return { ok: true }
      },
    }
    const denied = await executePush(
      parsePush({ action: 'push', repo, remote: 'origin', branch: 'main', force: true }),
      ctx('force-denied'),
      { remote },
    )
    expect(denied.ok).toBe(false)
    expect(tierOf(denied)).toBe(3)
    expect(denied.error?.code).toBe('E_DENIED')
    expect(denied.error?.required_tier).toBe(3)
    expect(denied.error?.required_triggers).toEqual(['git_force_push'])
    expect(calls).toHaveLength(0)

    // A voice approval of the same grant is never a tier-3 approval at the tool.
    const voiced = await executePush(
      parsePush({ action: 'push', repo, remote: 'origin', branch: 'main', force: true }),
      ctx('force-voice', false, { triggers: ['git_force_push'], method: 'voice' }),
      { remote },
    )
    expect(voiced.ok).toBe(false)
    expect(voiced.error?.code).toBe('E_DENIED')
    expect(voiced.error?.required_tier).toBe(3)
    expect(calls).toHaveLength(0)

    const capped = await executePush(
      parsePush({
        action: 'push',
        repo,
        remote: 'origin',
        branch: 'main',
        force: true,
      }),
      ctx('force-capped', false, { tier: 2, triggers: ['git_force_push'], method: 'auto' }),
      { remote },
    )
    expect(capped.ok).toBe(false)
    expect(tierOf(capped)).toBe(3)
    expect(calls).toHaveLength(0)

    const confirmed = await executePush(
      parsePush({
        action: 'push',
        repo,
        remote: 'origin',
        branch: 'main',
        force: true,
        lease: true,
      }),
      ctx('force-ok', false, { triggers: ['git_force_push'] }),
      { remote },
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.undo_handle).toBeNull()
    expect(confirmed.undo_unavailable_reason).toBe('a published ref is not undone locally')
    expect(calls).toEqual([expect.objectContaining({ op: 'push', force: true, lease: true, url: '' })])

    const leased = await executePush(
      parsePush({ action: 'push', repo, remote: 'origin', branch: 'main', lease: true }),
      ctx('lease', true),
    )
    expect(leased.ok).toBe(true)
    expect(leased.dry_run).toBe(true)
    expect(tierOf(leased)).toBe(2)
    expect(calls).toHaveLength(1)
  })

  it('failure path: push returns E_UNSUPPORTED when the remote is refused', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const commands: string[] = []
    const { push } = createGitTools({
      runner: {
        async run(command) {
          commands.push(command)
          return { exitCode: 0, stdout: '' }
        },
      },
    })
    const result = await push.run(
      { action: 'push', repo, remote: 'origin', branch: 'main' },
      ctx('push-refuse'),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('this tool does not contact a remote')
    expect(commands).toHaveLength(0)
    const url = await push.run(
      { action: 'push', repo, remote: 'https://github.com/example/repo.git', branch: 'main' },
      ctx('push-url'),
    )
    expect(url.ok).toBe(false)
    expect(url.error?.code).toBe('E_UNSUPPORTED')
    expect(commands).toHaveLength(0)
  })
})

describe.skipIf(!PTY_TESTS)('dev.git.commit', () => {
  it('a detected secret blocks staging', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    writeFileSync(path.join(repo, 'notes.txt'), `${CANARY}\ntoken=${TOKEN}\n`)
    const lines: string[] = []
    const { commit, push } = createGitTools({
      runner: quiet(),
      remote: {
        async call() {
          return { ok: false, code: 'E_UNSUPPORTED', explanation: TOKEN }
        },
      },
      logger: createLogger((line) => {
        lines.push(line)
      }),
    })
    const staged = await commit.run({ action: 'stage', repo, paths: ['notes.txt'] }, ctx('secret-stage'))
    expect(staged.ok).toBe(false)
    expect(staged.error?.explanation).toBe(SECRET_BLOCKED)
    const message = await commit.run(
      { action: 'commit', repo, message: TOKEN },
      ctx('secret-message'),
    )
    expect(message.ok).toBe(false)
    expect(message.error?.explanation).toBe(SECRET_BLOCKED)
    gitDir(repo)
    const pushed = await push.run(
      { action: 'push', repo, remote: 'origin', branch: 'main' },
      ctx('secret-echo'),
    )
    expect(blob(staged).includes(TOKEN)).toBe(false)
    expect(blob(message).includes(TOKEN)).toBe(false)
    expect(blob(pushed).includes(TOKEN)).toBe(false)
    expect(blob(staged).includes(CANARY)).toBe(false)
    expect(lines.some((line) => line.includes(TOKEN) || line.includes(CANARY))).toBe(false)
  })

  it('failure path: commit returns E_UNSUPPORTED when the directory is not a repository', async () => {
    const root = scratch()
    const repo = path.join(root, 'empty')
    mkdirSync(repo)
    const result = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'Add auth routing' }),
      ctx('not-repo'),
      { runner: quiet() },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe(NOT_REPO)
  })

  it('replays a commit with the same idempotency key', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const calls: string[] = []
    const runner: CommandRunner = {
      async run(command) {
        calls.push(command)
        if (command.startsWith('git config user.name')) return { exitCode: 0, stdout: 'Ada\n' }
        if (command.startsWith('git config user.email')) return { exitCode: 0, stdout: 'ada@example.test\n' }
        if (command.startsWith('git diff')) return { exitCode: 0, stdout: 'notes.txt\n' }
        if (command.startsWith('git rev-parse')) return { exitCode: 1, stdout: '' }
        return { exitCode: 0, stdout: '' }
      },
    }
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    const { commit } = createGitTools({ runner })
    const input = { action: 'commit', repo, message: 'add notes' }
    const first = await commit.run(input, ctx('commit-once'))
    expect(first.ok).toBe(true)
    const replay = await commit.run(input, ctx('commit-once'))
    expect(replay).toEqual(first)
    const reused = await commit.run(
      { action: 'commit', repo, message: 'other notes' },
      ctx('commit-once'),
    )
    expect(reused.ok).toBe(false)
    expect(reused.error?.explanation).toBe(KEY_REUSED)
    expect(calls.filter((command) => command.startsWith('git commit -F'))).toHaveLength(1)
  })
})

describe.skipIf(!PTY_TESTS)('dev.git.clone', () => {
  it('failure path: clone returns E_UNSUPPORTED when git is missing', async () => {
    const root = scratch()
    const dest = path.join(root, 'fresh')
    const missing = await executeClone(parseClone({ action: 'init', path: dest }), ctx('clone-miss'), {
      runner: {
        async run() {
          return { exitCode: 127, stdout: TOKEN }
        },
      },
    })
    expect(missing.ok).toBe(false)
    expect(missing.error?.code).toBe('E_UNSUPPORTED')
    expect(missing.error?.explanation).toBe(GIT_MISSING)
    expect(blob(missing).includes(TOKEN)).toBe(false)

    const network = await executeClone(
      parseClone({ action: 'clone', path: path.join(root, 'net'), url: 'https://github.com/example/repo.git' }),
      ctx('clone-net'),
      { runner: quiet() },
    )
    expect(network.ok).toBe(false)
    expect(network.error?.code).toBe('E_UNSUPPORTED')
    expect(network.error?.explanation).toBe('this tool does not contact a remote')
  })

  it('blocks a url that contains a secret', async () => {
    const root = scratch()
    const result = await executeClone(
      parseClone({
        action: 'clone',
        path: path.join(root, 'repo'),
        url: `https://${TOKEN}@github.com/example/repo.git`,
        via: 'gh',
      }),
      ctx('clone-secret'),
      { runner: quiet() },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.explanation).toBe(SECRET_BLOCKED)
    expect(blob(result).includes(TOKEN)).toBe(false)
  })

  it('init undo removes only the created repository', async () => {
    const root = scratch()
    writeFileSync(path.join(root, 'keep'), 'stay')
    const dest = path.join(root, 'fresh')
    const runner: CommandRunner = {
      async run() {
        mkdirSync(path.join(dest, '.git'), { recursive: true })
        return { exitCode: 0, stdout: '' }
      },
    }
    const created = await executeClone(parseClone({ action: 'init', path: dest }), ctx('init-undo'), {
      runner,
    })
    expect(created.ok).toBe(true)
    expect(typeof created.undo_handle).toBe('string')
    const undone = await undoGit(created.undo_handle ?? '', { runner: quiet(), grant: ctx().grant })
    expect(undone.ok).toBe(true)
    expect(readFileSync(path.join(root, 'keep'), 'utf8')).toBe('stay')
  })
})

describe.skipIf(!PTY_TESTS)('dev.git.resolve', () => {
  it('conflict flow runs tests before staging', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const file = path.join(repo, 'app.js')
    writeFileSync(file, '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n')
    const calls: string[] = []
    let sawResolved = false
    const runner: CommandRunner = {
      async run(command) {
        calls.push(command)
        if (command === 'pnpm test') {
          const text = readFileSync(file, 'utf8')
          sawResolved = text === 'theirs\n' && !calls.some((item) => item.startsWith('git add'))
        }
        return { exitCode: 0, stdout: '' }
      },
    }
    const result = await executeResolve(
      parseResolve({ repo, paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm' }),
      ctx('resolve-ok'),
      { runner },
    )
    expect(result.ok).toBe(true)
    expect(result.after).toMatchObject({ staged: true, finalized: false })
    expect(sawResolved).toBe(true)
    expect(calls).toEqual(['pnpm test', "git add -- 'app.js'"])
  })

  it('failure path: resolve does not stage when tests fail', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const file = path.join(repo, 'app.js')
    const original = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n'
    writeFileSync(file, original)
    const calls: string[] = []
    const result = await executeResolve(
      parseResolve({ repo, paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm' }),
      ctx('resolve-fail'),
      {
        runner: {
          async run(command) {
            calls.push(command)
            expect(readFileSync(file, 'utf8').includes('<<<<<<<')).toBe(false)
            return { exitCode: 1, stdout: '' }
          },
        },
      },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe(TESTS_FAILED)
    expect(calls).toEqual(['pnpm test'])
    expect(readFileSync(file, 'utf8')).toBe(original)

    writeFileSync(file, 'ok\n')
    const none = await executeResolve(
      parseResolve({ repo, paths: ['app.js'], rule: 'ours', test_runner: 'node', test_script: 'check.js' }),
      ctx('resolve-none', true),
      { runner: quiet() },
    )
    expect(none.ok).toBe(false)
    expect(none.error?.code).toBe('E_UNSUPPORTED')
    expect(none.error?.explanation).toBe(NO_MARKERS)
  })
})

describe.skipIf(!PTY_TESTS)('git runner environment', () => {
  it('every git call runs with the pager and credential prompts off', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    writeFileSync(path.join(repo, 'app.js'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n')
    const seen: string[] = []
    // A pty-like executor stand-in: records exactly what would reach the shell.
    const exec = async (args: { command: string }): Promise<ToolResult> => {
      seen.push(args.command)
      const stdout = args.command.includes('config user.name')
        ? 'Ada\n'
        : args.command.includes('config user.email')
          ? 'ada@example.test\n'
          : args.command.includes('diff --cached')
            ? 'notes.txt\n'
            : args.command.includes('rev-parse --abbrev-ref')
              ? 'main\n'
              : ''
      return {
        ok: true,
        dry_run: false,
        before: null,
        after: { stdout, stderr: '', exit_code: 0 },
        undo_handle: null,
        undo_unavailable_reason: 'a shell command has no general undo',
      }
    }
    const runner = createShellRunner(exec as never)
    const base = { repo }
    await executeCommit(parseCommit({ action: 'status', ...base }), ctx('env-status'), { runner })
    await executeCommit(parseCommit({ action: 'branch', ...base, name: 'topic' }), ctx('env-branch'), { runner })
    await executeCommit(parseCommit({ action: 'stage', ...base, paths: ['notes.txt'] }), ctx('env-stage'), { runner })
    await executeCommit(parseCommit({ action: 'commit', ...base, message: 'add notes' }), ctx('env-commit'), { runner })
    await executeResolve(
      parseResolve({ ...base, paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm', finalize: true }),
      ctx('env-resolve'),
      { runner },
    )
    const gitCalls = seen.filter((command) => command.includes('git '))
    expect(gitCalls.length).toBeGreaterThanOrEqual(10)
    for (const command of gitCalls) expect(command.startsWith(`${GIT_ENV} git `)).toBe(true)
    expect(GIT_ENV).toContain('GIT_PAGER=cat')
    expect(GIT_ENV).toContain('PAGER=cat')
    expect(GIT_ENV).toContain('GIT_TERMINAL_PROMPT=0')
    // Non-git commands such as the test runner are left alone.
    expect(seen.some((command) => command === 'pnpm test')).toBe(true)
  })
})

const IDENTITY_ENV = ['HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']

/**
 * Real git in a temp repo. HOME and the global config point at an empty temp
 * location so the host's identity, hooks path and config cannot leak in. The
 * identity, when a test wants one, goes in the temp repo's LOCAL config only.
 */
describe.skipIf(!PTY_TESTS)('dev.git.commit with real git', { timeout: 20_000 }, () => {
  const saved = new Map<string, string | undefined>()

  beforeEach(() => {
    for (const key of IDENTITY_ENV) saved.set(key, process.env[key])
    const home = scratch()
    process.env.HOME = home
    process.env.GIT_CONFIG_GLOBAL = path.join(home, 'gitconfig')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) {
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  function git(repo: string, ...args: string[]): string {
    return execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
  }

  function realRepo(identity: boolean): { root: string; repo: string } {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    git(repo, 'init', '-q')
    if (identity) {
      git(repo, 'config', 'user.name', 'Local Tester')
      git(repo, 'config', 'user.email', 'local@example.test')
    }
    return { root, repo }
  }

  function commitCount(repo: string): number {
    try {
      return Number(git(repo, 'rev-list', '--count', 'HEAD').trim())
    } catch {
      return 0
    }
  }

  const runner = createShellRunner()

  it('product commit commands carry no identity override and no --no-verify', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    writeFileSync(path.join(repo, 'app.js'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n')
    const calls: string[] = []
    const recording: CommandRunner = {
      async run(command) {
        calls.push(command)
        if (command.startsWith('git config user.name')) return { exitCode: 0, stdout: 'Ada\n' }
        if (command.startsWith('git config user.email')) return { exitCode: 0, stdout: 'ada@example.test\n' }
        if (command.startsWith('git diff')) return { exitCode: 0, stdout: 'app.js\n' }
        if (command.startsWith('git rev-parse')) return { exitCode: 1, stdout: '' }
        return { exitCode: 0, stdout: '' }
      },
    }
    const committed = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'add app' }),
      ctx('cmd-shape'),
      { runner: recording },
    )
    expect(committed.ok).toBe(true)
    const finalized = await executeResolve(
      parseResolve({ repo, paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm', finalize: true }),
      ctx('cmd-shape-resolve'),
      { runner: recording },
    )
    expect(finalized.ok).toBe(true)
    const commits = calls.filter((command) => /\bcommit\b/.test(command))
    expect(commits).toHaveLength(2)
    for (const command of calls) {
      expect(command.includes('--no-verify')).toBe(false)
      expect(command.includes('-c user.')).toBe(false)
      expect(command.includes('user.email=')).toBe(false)
    }
    for (const dir of ['commit.ts', 'resolve.ts']) {
      const text = readFileSync(new URL(`./${dir}`, import.meta.url), 'utf8')
      expect(text.includes('--no-verify')).toBe(false)
      expect(text.includes('user.email=')).toBe(false)
    }
  })

  it('failure path: resolve with finalize refuses a missing identity before touching files', async () => {
    const root = scratch()
    const repo = path.join(root, 'repo')
    mkdirSync(repo)
    gitDir(repo)
    const file = path.join(repo, 'app.js')
    const original = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature\n'
    writeFileSync(file, original)
    const calls: string[] = []
    const result = await executeResolve(
      parseResolve({ repo, paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm', finalize: true }),
      ctx('resolve-no-identity'),
      {
        runner: {
          async run(command) {
            calls.push(command)
            return { exitCode: 1, stdout: '' }
          },
        },
      },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe(NO_IDENTITY)
    expect(calls).toEqual(['git config user.name'])
    expect(readFileSync(file, 'utf8')).toBe(original)
  })

  it('failure path: a missing git identity returns E_DENIED and does not commit', async () => {
    const { root, repo } = realRepo(false)
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    git(repo, 'add', 'notes.txt')
    const result = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'add notes' }),
      ctx('no-identity'),
      { runner },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation).toBe(NO_IDENTITY)
    expect(result.error?.explanation).toContain('git config user.name')
    expect(commitCount(repo)).toBe(0)

    git(repo, 'config', 'user.name', 'Only Name')
    const half = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'add notes' }),
      ctx('half-identity'),
      { runner },
    )
    expect(half.error?.explanation).toBe(NO_IDENTITY)
    expect(commitCount(repo)).toBe(0)
  })

  it('commits as the repository identity', async () => {
    const { root, repo } = realRepo(true)
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    git(repo, 'add', 'notes.txt')
    const result = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'add notes' }),
      ctx('with-identity'),
      { runner },
    )
    expect(result.ok).toBe(true)
    expect(git(repo, 'log', '-1', '--format=%an <%ae>').trim()).toBe('Local Tester <local@example.test>')
  })

  it('failure path: a failing pre-commit hook blocks the commit and is reported without secrets', async () => {
    const { root, repo } = realRepo(true)
    const counter = path.join(root, 'hook-runs')
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    writeFileSync(
      hook,
      `#!/bin/sh\necho run >> '${counter}'\necho "lint: forbidden pattern found token=${TOKEN}" >&2\nexit 1\n`,
    )
    chmodSync(hook, 0o755)
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    git(repo, 'add', 'notes.txt')
    const result = await executeCommit(
      parseCommit({ action: 'commit', repo, message: 'add notes' }),
      ctx('hook-fails'),
      { runner },
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.explanation.startsWith(COMMIT_REJECTED)).toBe(true)
    expect(result.error?.explanation).toContain('lint: forbidden pattern found')
    expect(blob(result).includes(TOKEN)).toBe(false)
    expect(commitCount(repo)).toBe(0)
    // One run: the hook was honored once and there was no retry without it.
    expect(readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1)
    expect(readdirNoMessage(repo)).toBe(true)
  })

  it('a detected secret still blocks staging and committing', async () => {
    const { root, repo } = realRepo(true)
    writeFileSync(path.join(repo, 'notes.txt'), `token=${TOKEN}\n`)
    const { commit } = createGitTools({ runner })
    const staged = await commit.run({ action: 'stage', repo, paths: ['notes.txt'] }, ctx('real-secret-stage'))
    expect(staged.ok).toBe(false)
    expect(staged.error?.explanation).toBe(SECRET_BLOCKED)
    expect(git(repo, 'diff', '--cached', '--name-only').trim()).toBe('')

    // Staged by hand, bypassing the tool: the commit path scans again.
    git(repo, 'add', 'notes.txt')
    const committed = await commit.run({ action: 'commit', repo, message: 'add notes' }, ctx('real-secret-commit'))
    expect(committed.ok).toBe(false)
    expect(committed.error?.explanation).toBe(SECRET_BLOCKED)
    expect(commitCount(repo)).toBe(0)
    expect(blob(committed).includes(TOKEN)).toBe(false)
  })
})

describe('ADR-0011 grant', () => {
  const RESERVED = ['roots', 'policy', 'allowed_tier', 'confirmed', 'resend_confirmed', 'org_domains', 'bin', 'grant']

  it('reserved keys are rejected by every schema', () => {
    for (const key of RESERVED) {
      const extra = { [key]: key === 'roots' ? ['/'] : true }
      expect(() => parseClone({ action: 'init', path: '/x/y', ...extra })).toThrow()
      expect(() => parseCommit({ action: 'status', repo: '/x/y', ...extra })).toThrow()
      expect(() => parsePush({ action: 'fetch', repo: '/x/y', remote: 'origin', branch: 'main', ...extra })).toThrow()
      expect(() => parseResolve({ repo: '/x/y', paths: ['a'], rule: 'ours', test_runner: 'node', ...extra })).toThrow()
    }
  })

  it('a grant below the computed tier is E_DENIED with required_tier; a dry run reports the tier instead', async () => {
    const root = scratch()
    const outsideRepo = path.join(scratch(), 'repo')
    mkdirSync(outsideRepo)
    gitDir(outsideRepo)
    const grant = { roots: [root], tier: 1 as const, method: 'auto' as const }
    const { commit, push } = createGitTools({ runner: quiet() })
    const live = await commit.run({ action: 'status', repo: outsideRepo }, ctx('below', false, grant))
    expect(live.error?.code).toBe('E_DENIED')
    expect(live.error?.required_tier).toBe(3)
    expect(live.error?.required_triggers).toEqual(['path_outside_root'])
    const dry = await commit.run({ action: 'status', repo: outsideRepo }, ctx(undefined, true, grant))
    expect(dry.ok).toBe(true)
    expect(dry.required_tier).toBe(3)
    expect(dry.required_triggers).toEqual(['path_outside_root'])
    const base = await push.run({ action: 'fetch', repo: path.join(root, 'r'), remote: 'origin', branch: 'main' }, ctx(undefined, true, grant))
    expect(base.required_tier).toBe(2)
    expect(base.required_triggers).toEqual([])
  })

  it('a tier-3 effect approved by voice is E_DENIED', async () => {
    const root = scratch()
    const outsideRepo = path.join(scratch(), 'repo')
    mkdirSync(outsideRepo)
    gitDir(outsideRepo)
    const { commit } = createGitTools({ runner: quiet() })
    const result = await commit.run(
      { action: 'status', repo: outsideRepo },
      ctx('voice', false, { roots: [root], triggers: ['path_outside_root'], method: 'voice' }),
    )
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.error?.required_tier).toBe(3)
  })

  it('an undo runs under the grant of the call that asks, not roots from an earlier call', async () => {
    const root = scratch()
    const dest = path.join(root, 'made')
    // A stand-in for `git init`: the real shell runner needs the PTY helper, which plain Linux CI does not have.
    const init: CommandRunner = {
      async run() {
        gitDir(dest)
        return { exitCode: 0, stdout: '' }
      },
    }
    const created = await executeClone(parseClone({ action: 'init', path: dest }), ctx('undo-grant'), { runner: init })
    expect(created.ok).toBe(true)
    const refused = await undoGit(created.undo_handle ?? '', { runner: quiet(), grant: ctx(undefined, false, { roots: [] }).grant })
    expect(refused.ok).toBe(false)
  })
})

function readdirNoMessage(repo: string): boolean {
  // The temporary message file is removed even when the hook rejects the commit.
  return !readdirSync(path.join(repo, '.git')).some((name) => name.startsWith('omnis-commit-'))
}
