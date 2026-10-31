import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { beforeAll, afterEach, describe, expect, it } from 'vitest'
import { assessCommand, executeShell, shellCapability, type ShellArgs, type ShellCall } from '../../shell/src/index.js'
import { CapabilitySchema, createId, createLogger, type ToolContext, type ToolResult } from './deps.js'
import {
  PS_COMMAND,
  jestCommand,
  killPort as raw_killPort,
  lsofCommand,
  lookupPort as raw_lookupPort,
  parseJestReport,
  parseLsof,
  parsePytestReport,
  portKill,
  portKillCapability,
  portLookup,
  portLookupCapability,
  pytestCommand,
  runTests as raw_runTests,
  shellExecutor,
  testRun,
  testRunCapability,
  type PortHost,
  type PortKillArgs,
  type TestRunArgs,
} from './index.js'
import { PTY_TESTS, useHelperPty } from '../../shell/src/testing/helper-binary.js'
import { rootsAsGrant, testGrant } from '../../../../shared/src/testing/grant.js'

// T-025: these tests name roots beside the arguments; the helper turns them into the grant, as the executor does.
const killPort = rootsAsGrant(raw_killPort)
const lookupPort = rootsAsGrant(raw_lookupPort)
const runTests = rootsAsGrant(raw_runTests)

// T-127: the PTY comes from the compiled helper, not /usr/bin/python3.
// ADR-0010 §10: the PTY helper is Swift on macOS and the Rust helper in the Linux live container (T-411).
beforeAll(async () => {
  if (!PTY_TESTS) return
  await useHelperPty()
}, 240_000)

const dirs: string[] = []
const SECRET = 'plain-secret-t123'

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

function ctx(over: Partial<ToolContext> = {}): ToolContext {
  return { dryRun: false, idempotencyKey: createId('t123'), signal: undefined, ...over }
}

function shellOk(stdout: string, exitCode = 0): ToolResult {
  return {
    ok: true,
    dry_run: false,
    before: null,
    after: { stdout, stderr: '', exit_code: exitCode },
    undo_handle: null,
    undo_unavailable_reason: 'a shell command has no general undo',
  }
}

function shellFail(code: 'E_TIMEOUT' | 'E_DENIED' | 'E_UNSUPPORTED', explanation: string, stdout = ''): ToolResult {
  return {
    ok: false,
    dry_run: false,
    before: null,
    after: { stdout, stderr: '', exit_code: null },
    undo_handle: null,
    undo_unavailable_reason: 'a shell command has no general undo',
    error: { code, explanation },
  }
}

function runArgs(dir: string, over: Partial<TestRunArgs> = {}): TestRunArgs {
  return {
    runner: 'jest',
    cwd: dir,
    path: path.join(dir, 'report.json'),
    roots: [dir],
    timeout_ms: 1000,
    ...over,
  }
}

function killArgs(dir: string, over: Partial<PortKillArgs> = {}): PortKillArgs {
  return {
    port: 3000,
    protocol: 'tcp',
    pid: 4242,
    cwd: dir,
    roots: [dir],
    timeout_ms: 1000,
    ...over,
  }
}

function host(execute: PortHost['execute'], over: Partial<PortHost> = {}): PortHost {
  return {
    execute,
    os: 'darwin',
    uid: 501,
    selfPid: 88888,
    signal() {
      throw new Error('signaled')
    },
    ...over,
  }
}

const LISTENER = 'p4242\ncnode\nu501\nn127.0.0.1:3000\n'
const TABLE = '100 1 501 Terminal\n4242 100 501 node\n4243 4242 501 next-server\n4244 4242 0 helper\n'

function scripted(lsof: string[], ps = TABLE): { execute: PortHost['execute']; commands: string[] } {
  const commands: string[] = []
  let n = 0
  const execute: PortHost['execute'] = async (args) => {
    commands.push(args.command)
    if (args.command.startsWith('lsof')) {
      const body = lsof[Math.min(n, lsof.length - 1)] ?? ''
      n += 1
      return shellOk(body)
    }
    if (args.command.startsWith('ps ')) return shellOk(ps)
    return shellOk('')
  }
  return { execute, commands }
}

describe('T-123 test parsers and ports', () => {
  it('capabilities keep the contract', () => {
    expect(testRunCapability.id).toBe('dev.test.run')
    expect(testRunCapability.tier).toBe(1)
    expect(testRunCapability.rungs).toEqual(['T0'])
    expect(testRunCapability.dry_run).toBe(true)
    expect(testRunCapability.idempotency_key).toBe('dev.test.run')
    expect(testRunCapability.tier_escalation).toEqual([{ trigger: 'path_outside_root', raise_to: 3 }])
    expect(portLookupCapability.tier).toBe(0)
    expect(portLookupCapability.rungs).toEqual(['T0'])
    expect(portLookupCapability.dry_run).toBe(false)
    expect(portKillCapability.id).toBe('dev.port.kill')
    expect(portKillCapability.tier).toBe(3)
    expect(portKillCapability.rungs).toEqual(['T0'])
    expect(portKillCapability.dry_run).toBe(true)
    expect(portKillCapability.idempotency_key).toBe('dev.port.kill')
    expect(portKillCapability.tier_escalation).toEqual([])
    for (const capability of [testRunCapability, portLookupCapability, portKillCapability]) {
      expect(capability.rungs).not.toContain('T5')
      expect(CapabilitySchema.parse(capability)).toMatchObject({ id: capability.id, tier: capability.tier })
    }
    expect(testRun.id).toBe('dev.test.run')
    expect(portLookup.id).toBe('dev.port.lookup')
    expect(portKill.tier).toBe(3)
    expect(testRun.args.toJSONSchema()).toMatchObject({ type: 'object' })
    expect(shellExecutor).toBe(executeShell)
  })

  it('does not import the harness or the http package', () => {
    const names = readdirSync(import.meta.dirname).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(names.length).toBeGreaterThan(0)
    const texts = names.map((name) => readFileSync(path.join(import.meta.dirname, name), 'utf8'))
    for (const text of texts) {
      expect(text).not.toMatch(/@omnis\/harness/)
      expect(text).not.toMatch(/dev-infra\/http/)
      expect(text).not.toMatch(/child_process|node-pty|spawn\(/)
    }
    expect(texts.some((text) => text.includes('shellExecutor'))).toBe(true)
  })

  it('Jest and pytest report fixtures parse', async () => {
    const fixtures = path.join(import.meta.dirname, 'fixtures')
    const jestReport = parseJestReport(readFileSync(path.join(fixtures, 'jest-failed.json'), 'utf8'))
    expect(jestReport).toMatchObject({ passed: 1, failed: 1, pending: 0, omitted: 0 })
    expect(jestReport?.failures).toEqual([
      {
        name: 'math subtracts',
        file: 'sample.test.js',
        line: 12,
        message: expect.stringContaining('Expected: 2'),
        expected: '2',
        actual: '1',
      },
    ])
    const pytestReport = parsePytestReport(readFileSync(path.join(fixtures, 'pytest-failed.xml'), 'utf8'))
    expect(pytestReport).toMatchObject({ passed: 1, failed: 1, pending: 1, omitted: 0 })
    expect(pytestReport?.failures[0]).toMatchObject({
      name: 'test_math::test_subtracts',
      file: 'test_math.py',
      line: 9,
    })
    expect(pytestReport?.failures[0]?.message).toContain('assert 1 == 2')

    const dir = scratch()
    const jestPath = path.join(dir, 'report.json')
    writeFileSync(jestPath, readFileSync(path.join(fixtures, 'jest-failed.json')))
    const ran = await runTests(runArgs(dir, { path: jestPath }), ctx(), async () => shellOk(''))
    expect(ran.ok).toBe(true)
    expect(ran.after).toMatchObject({ runner: 'jest', failed: 1, failures: [{ name: 'math subtracts', line: 12 }] })
    const xmlPath = path.join(dir, 'pytest.xml')
    writeFileSync(xmlPath, readFileSync(path.join(fixtures, 'pytest-failed.xml')))
    const pytest = await runTests(runArgs(dir, { runner: 'pytest', path: xmlPath }), ctx(), async () => shellOk(''))
    expect(pytest.after).toMatchObject({ runner: 'pytest', failed: 1, pending: 1 })
  })

  it('the tool never kills a process it does not own', async () => {
    const dir = scratch()
    const cases: Array<{ name: string; args: Partial<PortKillArgs>; lsof: string[]; ps?: string; uid?: number; selfPid?: number }> = [
      { name: 'root', args: { pid: 77 }, lsof: ['p77\ncnode\nu0\nn127.0.0.1:3000\n'], ps: '77 1 0 node\n' },
      { name: 'launchd', args: { pid: 50 }, lsof: ['p50\nclaunchd\nu501\nn127.0.0.1:9\n'], ps: '50 1 501 launchd\n' },
      { name: 'wrong pid', args: { pid: 999 }, lsof: [LISTENER] },
      { name: 'self', args: { pid: 4242 }, lsof: [LISTENER], selfPid: 4242 },
      { name: 'replaced', args: { pid: 4242 }, lsof: [LISTENER, 'p9999\ncnode\nu501\nn127.0.0.1:3000\n'] },
    ]
    for (const entry of cases) {
      const script = scripted(entry.lsof, entry.ps)
      const signaled: number[] = []
      const result = await killPort(
        killArgs(dir, entry.args),
        ctx(),
        host(script.execute, {
          uid: entry.uid ?? 501,
          selfPid: entry.selfPid ?? 88888,
          signal(pid) {
            signaled.push(pid)
          },
        }),
      )
      expect(result.ok, entry.name).toBe(false)
      expect(result.error?.code, entry.name).toBe('E_DENIED')
      expect(signaled, entry.name).toEqual([])
    }
  })

  it('kills the owned process tree and not its parent', async () => {
    const dir = scratch()
    const script = scripted([LISTENER, LISTENER])
    const signaled: number[] = []
    const preview = await killPort(killArgs(dir), ctx({ dryRun: true }), host(script.execute, {
      signal(pid) {
        signaled.push(pid)
      },
    }))
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    expect(preview.after).toMatchObject({ planned: [4243, 4242], signal: 'SIGTERM' })
    expect(signaled).toEqual([])
    const live = scripted([LISTENER, LISTENER])
    const result = await killPort(killArgs(dir), ctx(), host(live.execute, {
      signal(pid) {
        signaled.push(pid)
      },
    }))
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ signaled: [4243, 4242], signal: 'SIGTERM' })
    expect(result.undo_handle).toBeNull()
    expect(result.undo_unavailable_reason).toBe('a terminated process cannot be restored')
    expect(signaled).toEqual([4243, 4242])
    expect(live.commands.filter((command) => command.startsWith('lsof'))).toHaveLength(2)
    expect(live.commands).toContain(PS_COMMAND)
  })

  it('a repeated kill key does not signal twice', async () => {
    const dir = scratch()
    const key = createId('t123')
    const signaled: number[] = []
    const firstScript = scripted([LISTENER, LISTENER])
    const fake = host(firstScript.execute, {
      signal(pid) {
        signaled.push(pid)
      },
    })
    const first = await killPort(killArgs(dir), ctx({ idempotencyKey: key }), fake)
    const second = await killPort(killArgs(dir), ctx({ idempotencyKey: key }), fake)
    expect(second).toEqual(first)
    expect(signaled).toEqual([4243, 4242])
    const conflict = await killPort(killArgs(dir, { port: 3001 }), ctx({ idempotencyKey: key }), fake)
    expect(conflict.error?.code).toBe('E_DENIED')
    expect(signaled).toEqual([4243, 4242])
  })

  it('failure path: a malformed jest report is E_UNSUPPORTED', async () => {
    const dir = scratch()
    const report = path.join(dir, 'report.json')
    writeFileSync(report, `{ "token": "${SECRET}" }`)
    let calls = 0
    const result = await runTests(runArgs(dir, { path: report }), ctx(), async () => {
      calls += 1
      return shellOk('')
    })
    expect(calls).toBe(1)
    expect(result.ok).toBe(false)
    expect(result.error).toEqual({ code: 'E_UNSUPPORTED', explanation: 'the jest report is not machine-readable JSON' })
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  it('failure path: port lookup times out', async () => {
    const dir = scratch()
    const result = await lookupPort(
      { port: 3000, protocol: 'tcp', cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(),
      host(async () => shellFail('E_TIMEOUT', 'the deadline elapsed before the process group exited', SECRET)),
    )
    expect(result.error).toEqual({
      code: 'E_TIMEOUT',
      explanation: 'the deadline elapsed before the process group exited',
    })
    expect(JSON.stringify(result)).not.toContain(SECRET)
  })

  it('port lookup reports the listener and whether it is owned', async () => {
    const dir = scratch()
    const script = scripted([LISTENER])
    const result = await lookupPort(
      { port: 3000, protocol: 'tcp', cwd: dir, roots: [dir], timeout_ms: 1000 },
      ctx(),
      host(script.execute),
    )
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({
      listeners: [{ pid: 4242, uid: 501, command: 'node', addresses: ['127.0.0.1:3000'], owned: true }],
    })
    expect(script.commands[0]).toBe(lsofCommand('tcp', 3000))
  })

  it('a glob filter and an outside report do not reach the shell', async () => {
    const dir = scratch()
    const outside = scratch()
    let calls = 0
    const execute = async (): Promise<ToolResult> => {
      calls += 1
      return shellOk('')
    }
    const glob = await runTests(runArgs(dir, { filter: 'foo*' }), ctx(), execute)
    expect(glob.error?.code).toBe('E_DENIED')
    expect(glob.error?.explanation).toBe('the test filter is not a single safe token')
    const escaped = await runTests(runArgs(dir, { path: path.join(outside, 'report.json') }), ctx(), execute)
    expect(escaped.error?.code).toBe('E_DENIED')
    expect(calls).toBe(0)
    expect(JSON.stringify(glob)).not.toContain('foo*')
  })

  it('a test run goes to the shell sandboxed: offline, writing only the roots, temp and build caches (ADR-0012)', async () => {
    const dir = scratch()
    const seen: ShellCall[] = []
    await runTests(runArgs(dir), ctx(), async (_args, call) => {
      seen.push(call)
      return shellOk('')
    })
    expect(seen.length).toBeGreaterThan(0)
    for (const call of seen) {
      expect(call.sandbox?.network).toBe(false)
      expect(call.sandbox?.writable).toEqual(expect.arrayContaining([realpathSync(dir), '~/Library/Caches', '~/.cache']))
    }
  })

  it('dry run plans a jest command the shell policy allows', async () => {
    const dir = scratch()
    const cwd = realpathSync(dir)
    let calls = 0
    const preview = await runTests(runArgs(dir), ctx({ dryRun: true }), async () => {
      calls += 1
      return shellOk('')
    })
    expect(calls).toBe(0)
    expect(preview.ok).toBe(true)
    expect(preview.dry_run).toBe(true)
    const command = (preview.after as { command?: string }).command ?? ''
    expect(command.startsWith('jest --json --outputFile=')).toBe(true)
    const decision = assessCommand(shellCapability, { command, cwd, timeout_ms: 1000, background: false, network: false }, testGrant({ tier: 2, method: 'notify', roots: [cwd, dir] }))
    expect(decision.action).toBe('allow')
    expect(decision.escalations).toEqual([])
  })

  it('shell policy allows the lsof, ps, jest and pytest commands', () => {
    const dir = scratch()
    const cwd = realpathSync(dir)
    const report = path.join(cwd, 'report.json')
    const commands = [
      lsofCommand('tcp', 3000),
      lsofCommand('udp', 53),
      PS_COMMAND,
      jestCommand(report, 'sample.test.js'),
      pytestCommand(report, 'tests/test_math.py'),
    ]
    for (const command of commands) {
      expect(command, command).toBeTruthy()
      const args: ShellArgs = { command: command ?? '', cwd, timeout_ms: 1000, background: false, network: false }
      // The base grant the executor gives a tier-2 node: these fixed commands must not need a raise.
      const decision = assessCommand(shellCapability, args, testGrant({ tier: 2, method: 'notify', roots: [cwd, dir] }))
      expect(decision.action, command).toBe('allow')
      expect(decision.escalations, command).toEqual([])
    }
  })

  // Needs the real PTY: without the native helper, Linux reports E_UNSUPPORTED (as it should).
  it.skipIf(!PTY_TESTS)('lsof field text from the shell executor parses', async () => {
    const dir = scratch()
    const call: ShellCall = { dryRun: false, idempotencyKey: createId('t123'), grant: testGrant({ tier: 2, method: 'notify', roots: [dir] }) }
    const ran = await executeShell({ command: "printf '%s\\n' p4242 cnode u501 n127.0.0.1:3000", cwd: dir, timeout_ms: 5000, background: false, network: false }, call)
    expect(ran.ok).toBe(true)
    const stdout = (ran.after as { stdout?: string }).stdout ?? ''
    expect(parseLsof(stdout)).toEqual([{ pid: 4242, command: 'node', uid: 501, addresses: ['127.0.0.1:3000'] }])
  })

  it('a secret in a failure message is redacted', () => {
    const parsed = parseJestReport(
      JSON.stringify({
        testResults: [
          {
            name: 'a.test.js',
            assertionResults: [
              {
                status: 'failed',
                fullName: 'leaks',
                failureMessages: ['token sk-supersecretvalue'],
                location: { line: 3 },
              },
            ],
          },
        ],
      }),
    )
    expect(JSON.stringify(parsed)).not.toContain('sk-supersecretvalue')
    expect(parsed?.failures[0]?.message).toContain('[redacted]')
  })

  it('an unreadable process table does not signal', async () => {
    const dir = scratch()
    const signaled: number[] = []
    const result = await killPort(
      killArgs(dir),
      ctx(),
      host(async (args) => (args.command.startsWith('lsof') ? shellOk(LISTENER) : shellOk('not a table')), {
        signal(pid) {
          signaled.push(pid)
        },
      }),
    )
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(signaled).toEqual([])
  })

  it('logs do not include the runner command', async () => {
    const dir = scratch()
    const lines: string[] = []
    const report = path.join(dir, 'report.json')
    writeFileSync(report, readFileSync(path.join(import.meta.dirname, 'fixtures', 'jest-failed.json')))
    await runTests(runArgs(dir, { path: report }), ctx(), async () => shellOk(''), createLogger((line) => lines.push(line)))
    expect(lines.join('\n')).not.toContain('jest')
    expect(lines.join('\n')).not.toContain(report)
  })
})
