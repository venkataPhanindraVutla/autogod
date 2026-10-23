import { rootsAsGrant } from '../../../../shared/src/testing/grant.js'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ToolResultSchema } from '../../../../capability-spec/src/index.js'
import { createLogger } from '../../../../shared/src/index.js'
import { executeShell, type ShellArgs, type ShellCall } from '../../shell/src/index.js'
import {
  createPortHost,
  killPort as raw_killPort,
  lookupPort as raw_lookupPort,
  parseJestReport,
  parsePytestReport,
  portKillCapability,
  portLookupCapability,
  runTests as raw_runTests,
  shellExecutor,
  testRun,
  testRunCapability,
} from './index.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const killPort = rootsAsGrant(raw_killPort)
const lookupPort = rootsAsGrant(raw_lookupPort)
const runTests = rootsAsGrant(raw_runTests)

const dirs: string[] = []
const jestFixture = readFileSync(path.join(import.meta.dirname, 'fixtures/jest-failed.json'), 'utf8')
const pytestFixture = readFileSync(path.join(import.meta.dirname, 'fixtures/pytest-failed.xml'), 'utf8')

function scratch(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-t123-'))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

function shellOk(stdout: string, exitCode: number) {
  return {
    ok: true as const,
    dry_run: false,
    before: { cwd: 'scratch' },
    after: { stdout, stderr: '', exit_code: exitCode },
    undo_handle: null,
    undo_unavailable_reason: 'a shell command has no general undo',
  }
}

function ctx(idempotencyKey: string, dryRun = false) {
  return { dryRun, idempotencyKey, signal: undefined }
}

describe('T-123 test parsers and ports', () => {
  it('dev.test.run keeps the capability contract', () => {
    expect(testRunCapability.id).toBe('dev.test.run')
    expect(testRunCapability.tier).toBe(1)
    expect(testRunCapability.rungs).toEqual(['T0'])
    expect(testRunCapability.dry_run).toBe(true)
    expect(testRunCapability.idempotency_key).toBe('dev.test.run')
    expect(testRunCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(testRun.id).toBe('dev.test.run')
  })

  it('dev.port.lookup keeps the capability contract', () => {
    expect(portLookupCapability).toMatchObject({
      id: 'dev.port.lookup',
      tier: 0,
      rungs: ['T0'],
      dry_run: false,
      idempotency_key: 'dev.port.lookup',
      tier_escalation: [],
    })
  })

  it('dev.port.kill keeps the capability contract', () => {
    expect(portKillCapability).toMatchObject({
      id: 'dev.port.kill',
      tier: 3,
      rungs: ['T0'],
      dry_run: true,
      idempotency_key: 'dev.port.kill',
      tier_escalation: [],
    })
  })

  it('reuses the shell executor and does not import the harness or http', () => {
    expect(shellExecutor).toBe(executeShell)
    const sources = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(import.meta.dirname, name), 'utf8')
      expect(text, name).not.toMatch(/@omnis\/harness/)
      expect(text, name).not.toMatch(/dev-infra\/http/)
      expect(text, name).not.toContain('pty.openpty')
    }
  })

  it('Jest and pytest report fixtures parse', async () => {
    expect(parseJestReport(jestFixture)).toMatchObject({
      passed: 1,
      failed: 1,
      pending: 0,
      failures: [{ name: 'math subtracts', file: 'sample.test.js', line: 12, expected: '2', actual: '1' }],
    })
    expect(parsePytestReport(pytestFixture)).toMatchObject({
      passed: 1,
      failed: 1,
      pending: 1,
      failures: [{ name: 'test_math::test_subtracts', file: 'test_math.py', line: 9 }],
    })
    expect(parsePytestReport(pytestFixture)?.failures[0]?.message).toContain('assert 1 == 2')

    const dir = scratch()
    const lines: string[] = []
    const jestRun = await runTests(
      { runner: 'jest', cwd: dir, path: path.join(dir, 'jest.json'), roots: [dir], timeout_ms: 1000 },
      ctx('jest-fixture'),
      async (args) => {
        expect(args.command.startsWith('jest --json --outputFile=')).toBe(true)
        const file = /--outputFile='([^']+)'/.exec(args.command)?.[1]
        expect(file).toBeTruthy()
        writeFileSync(file!, jestFixture)
        return shellOk('', 1)
      },
      createLogger((line) => lines.push(line)),
    )
    expect(jestRun.ok).toBe(true)
    expect(jestRun.after).toMatchObject({ runner: 'jest', failed: 1, failures: [{ expected: '2', actual: '1' }] })
    expect(lines.join('\n')).not.toContain('Expected: 2')
    ToolResultSchema.parse(jestRun)

    const pytestRun = await runTests(
      { runner: 'pytest', cwd: dir, path: path.join(dir, 'pytest.xml'), roots: [dir], timeout_ms: 1000 },
      ctx('pytest-fixture'),
      async (args) => {
        expect(args.command.startsWith('pytest --junitxml=')).toBe(true)
        const file = /--junitxml='([^']+)'/.exec(args.command)?.[1]
        expect(file).toBeTruthy()
        writeFileSync(file!, pytestFixture)
        return shellOk('', 1)
      },
    )
    expect(pytestRun.ok).toBe(true)
    expect(pytestRun.after).toMatchObject({
      runner: 'pytest',
      failed: 1,
      failures: [{ name: 'test_math::test_subtracts', file: 'test_math.py', line: 9 }],
    })
    ToolResultSchema.parse(pytestRun)
  })

  it('failure path: an unreadable test report is unsupported', async () => {
    const dir = scratch()
    const result = await runTests(
      { runner: 'jest', cwd: dir, path: path.join(dir, 'jest.json'), roots: [dir], timeout_ms: 1000 },
      ctx('bad-jest'),
      async (args) => {
        const file = /--outputFile='([^']+)'/.exec(args.command)?.[1]
        writeFileSync(file!, 'not json')
        return shellOk('not json', 1)
      },
    )
    expect(result.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'the jest report is not machine-readable JSON',
    })
    expect(JSON.stringify(result)).not.toContain('not json')
  })

  it('dry_run does not execute and a path outside the roots is refused', async () => {
    const dir = scratch()
    const outside = scratch()
    let calls = 0
    const preview = await runTests(
      { runner: 'jest', cwd: dir, path: path.join(dir, 'jest.json'), roots: [dir], timeout_ms: 1000 },
      ctx('dry-test', true),
      async () => {
        calls += 1
        return shellOk('', 0)
      },
    )
    expect(preview.dry_run).toBe(true)
    expect(preview.undo_unavailable_reason).toBe('dry run applies nothing')
    expect(calls).toBe(0)
    const denied = await runTests(
      { runner: 'jest', cwd: outside, path: path.join(outside, 'jest.json'), roots: [dir], timeout_ms: 1000 },
      ctx('outside-test', true),
      async () => {
        calls += 1
        return shellOk('', 0)
      },
    )
    expect(denied.error?.code).toBe('E_DENIED')
    expect(denied.error?.explanation).toBe('the path is outside the granted roots')
    expect(calls).toBe(0)
  })

  it('failure path: lsof is unavailable', async () => {
    const dir = scratch()
    const lines: string[] = []
    const result = await lookupPort(
      { port: 3000, protocol: 'tcp', cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('lsof-missing'),
      createPortHost({
        os: 'darwin',
        uid: 501,
        selfPid: 99999,
        execute: async (args: ShellArgs, _call: ShellCall) => {
          expect(args.command).toBe('lsof -nP -iTCP:3000 -sTCP:LISTEN -F pcun')
          return shellOk('sk-supersecretvalue', 127)
        },
      }),
      createLogger((line) => lines.push(line)),
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'lsof is not available' })
    expect(JSON.stringify(result)).not.toContain('sk-supersecretvalue')
    expect(lines.join('\n')).not.toContain('sk-supersecretvalue')
  })

  it('the tool never kills a process it does not own', async () => {
    const dir = scratch()
    const signaled: number[] = []
    const hostFor = (lsof: string, ps: string) =>
      createPortHost({
        os: 'darwin',
        uid: 501,
        selfPid: 99999,
        signal(pid) {
          signaled.push(pid)
        },
        execute: async (args) => {
          if (args.command.startsWith('lsof ')) return shellOk(lsof, 0)
          if (args.command.startsWith('ps ')) return shellOk(ps, 0)
          throw new Error(`unexpected ${args.command}`)
        },
      })
    const ownedPs = ['    1     0     0 launchd', '  200     1   501 zsh', '  400   200   501 node', '  401   400   501 node'].join('\n')
    const owned = await killPort(
      { port: 3000, protocol: 'tcp', pid: 400, cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('kill-owned'),
      hostFor('p400\ncnode\nu501\nn*:3000\n', ownedPs),
    )
    expect(owned.ok).toBe(true)
    expect(owned.after).toMatchObject({ signaled: [401, 400], signal: 'SIGTERM' })
    expect(signaled).toEqual([401, 400])
    expect(signaled).not.toContain(1)
    expect(signaled).not.toContain(200)

    signaled.length = 0
    const rootListener = await killPort(
      { port: 80, protocol: 'tcp', pid: 50, cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('kill-root'),
      hostFor('p50\ncnginx\nu0\nn*:80\n', '   50     1     0 nginx'),
    )
    expect(rootListener.error).toEqual({ code: 'E_DENIED', explanation: 'the process is not owned' })
    expect(signaled).toEqual([])

    signaled.length = 0
    const unownedChild = await killPort(
      { port: 3000, protocol: 'tcp', pid: 400, cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('kill-child'),
      hostFor('p400\ncnode\nu501\nn*:3000\n', '  400   200   501 node\n  402   400     0 helper'),
    )
    expect(unownedChild.ok).toBe(true)
    expect(signaled).toEqual([400])
    expect(signaled).not.toContain(402)

    signaled.length = 0
    const daemon = await killPort(
      { port: 3000, protocol: 'tcp', pid: 70, cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('kill-daemon'),
      hostFor('p70\ncUserEventAgent\nu501\nn*:3000\n', '   70     1   501 UserEventAgent'),
    )
    expect(daemon.error?.code).toBe('E_DENIED')
    expect(signaled).toEqual([])
  })

  it('failure path: kill does not signal when lsof is unavailable', async () => {
    const dir = scratch()
    const signaled: number[] = []
    const result = await killPort(
      { port: 3000, protocol: 'tcp', pid: 400, cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx('kill-no-lsof'),
      createPortHost({
        os: 'darwin',
        uid: 501,
        selfPid: 99999,
        signal(pid) {
          signaled.push(pid)
        },
        execute: async () => shellOk('', 127),
      }),
    )
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'lsof is not available' })
    expect(signaled).toEqual([])
  })
})
