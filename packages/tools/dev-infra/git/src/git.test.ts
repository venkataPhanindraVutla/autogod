import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createLogger, type ToolContext, type ToolResultBody } from '../../../../shared/src/index.js'
import { cloneCapability, commitCapability, pushCapability, resolveCapability } from './capabilities.js'
import { executeClone } from './clone.js'
import { executeCommit } from './commit.js'
import { undoGit } from './journal.js'
import { executePush } from './push.js'
import { GIT_MISSING, KEY_REUSED, NOT_REPO, NO_MARKERS, SECRET_BLOCKED, TESTS_FAILED } from './result.js'
import { executeResolve } from './resolve.js'
import type { GitRemote, GitRemoteRequest } from './remote.js'
import type { CommandRunner } from './runner.js'
import { parseClone, parseCommit, parsePush, parseResolve } from './schema.js'
import { createGitTools } from './tools.js'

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

function ctx(key?: string, dryRun = false): ToolContext {
  return { dryRun, idempotencyKey: key, signal: undefined }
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

describe('T-122 contract', () => {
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

describe('dev.git.push', () => {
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
      parsePush({ action: 'push', repo, roots: [root], remote: 'origin', branch: 'main', force: true }),
      ctx('force-denied'),
      { remote },
    )
    expect(denied.ok).toBe(false)
    expect(tierOf(denied)).toBe(3)
    expect(denied.error?.code).toBe('E_DENIED')
    expect(denied.error?.explanation).toContain('git_force_push')
    expect(calls).toHaveLength(0)

    const capped = await executePush(
      parsePush({
        action: 'push',
        repo,
        roots: [root],
        remote: 'origin',
        branch: 'main',
        force: true,
        policy: { allowed_tier: 2, triggers: ['git_force_push'] },
      }),
      ctx('force-capped'),
      { remote },
    )
    expect(capped.ok).toBe(false)
    expect(tierOf(capped)).toBe(3)
    expect(calls).toHaveLength(0)

    const confirmed = await executePush(
      parsePush({
        action: 'push',
        repo,
        roots: [root],
        remote: 'origin',
        branch: 'main',
        force: true,
        lease: true,
        policy: { allowed_tier: 3, triggers: ['git_force_push'] },
      }),
      ctx('force-ok'),
      { remote },
    )
    expect(confirmed.ok).toBe(true)
    expect(confirmed.undo_handle).toBeNull()
    expect(confirmed.undo_unavailable_reason).toBe('a published ref is not undone locally')
    expect(calls).toEqual([expect.objectContaining({ op: 'push', force: true, lease: true, url: '' })])

    const leased = await executePush(
      parsePush({ action: 'push', repo, roots: [root], remote: 'origin', branch: 'main', lease: true }),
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
      { action: 'push', repo, roots: [root], remote: 'origin', branch: 'main' },
      ctx('push-refuse'),
    )
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(result.error?.explanation).toBe('this tool does not contact a remote')
    expect(commands).toHaveLength(0)
    const url = await push.run(
      { action: 'push', repo, roots: [root], remote: 'https://github.com/example/repo.git', branch: 'main' },
      ctx('push-url'),
    )
    expect(url.ok).toBe(false)
    expect(url.error?.code).toBe('E_UNSUPPORTED')
    expect(commands).toHaveLength(0)
  })
})

describe('dev.git.commit', () => {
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
    const staged = await commit.run({ action: 'stage', repo, roots: [root], paths: ['notes.txt'] }, ctx('secret-stage'))
    expect(staged.ok).toBe(false)
    expect(staged.error?.explanation).toBe(SECRET_BLOCKED)
    const message = await commit.run(
      { action: 'commit', repo, roots: [root], message: TOKEN },
      ctx('secret-message'),
    )
    expect(message.ok).toBe(false)
    expect(message.error?.explanation).toBe(SECRET_BLOCKED)
    gitDir(repo)
    const pushed = await push.run(
      { action: 'push', repo, roots: [root], remote: 'origin', branch: 'main' },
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
      parseCommit({ action: 'commit', repo, roots: [root], message: 'Add auth routing' }),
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
        if (command.startsWith('git diff')) return { exitCode: 0, stdout: 'notes.txt\n' }
        if (command.startsWith('git rev-parse')) return { exitCode: 1, stdout: '' }
        return { exitCode: 0, stdout: '' }
      },
    }
    writeFileSync(path.join(repo, 'notes.txt'), 'hello\n')
    const { commit } = createGitTools({ runner })
    const input = { action: 'commit', repo, roots: [root], message: 'add notes' }
    const first = await commit.run(input, ctx('commit-once'))
    expect(first.ok).toBe(true)
    const replay = await commit.run(input, ctx('commit-once'))
    expect(replay).toEqual(first)
    const reused = await commit.run(
      { action: 'commit', repo, roots: [root], message: 'other notes' },
      ctx('commit-once'),
    )
    expect(reused.ok).toBe(false)
    expect(reused.error?.explanation).toBe(KEY_REUSED)
    expect(calls.filter((command) => command.includes('commit --no-verify -F'))).toHaveLength(1)
  })
})

describe('dev.git.clone', () => {
  it('failure path: clone returns E_UNSUPPORTED when git is missing', async () => {
    const root = scratch()
    const dest = path.join(root, 'fresh')
    const missing = await executeClone(parseClone({ action: 'init', path: dest, roots: [root] }), ctx('clone-miss'), {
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
      parseClone({ action: 'clone', path: path.join(root, 'net'), url: 'https://github.com/example/repo.git', roots: [root] }),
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
        roots: [root],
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
    const created = await executeClone(parseClone({ action: 'init', path: dest, roots: [root] }), ctx('init-undo'), {
      runner,
    })
    expect(created.ok).toBe(true)
    expect(typeof created.undo_handle).toBe('string')
    const undone = await undoGit(created.undo_handle ?? '', { runner: quiet() })
    expect(undone.ok).toBe(true)
    expect(readFileSync(path.join(root, 'keep'), 'utf8')).toBe('stay')
  })
})

describe('dev.git.resolve', () => {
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
      parseResolve({ repo, roots: [root], paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm' }),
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
      parseResolve({ repo, roots: [root], paths: ['app.js'], rule: 'theirs', test_runner: 'pnpm' }),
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
      parseResolve({ repo, roots: [root], paths: ['app.js'], rule: 'ours', test_runner: 'node', test_script: 'check.js' }),
      ctx('resolve-none', true),
      { runner: quiet() },
    )
    expect(none.ok).toBe(false)
    expect(none.error?.code).toBe('E_UNSUPPORTED')
    expect(none.error?.explanation).toBe(NO_MARKERS)
  })
})
