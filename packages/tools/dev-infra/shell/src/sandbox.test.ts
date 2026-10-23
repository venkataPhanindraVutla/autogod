import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { createId } from '@omnis/shared'
import { testGrant } from '@omnis/shared/testing/grant'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { executeShell, shellTool, toolGrant, toolSandbox, type ShellArgs, type ShellCall } from './index.js'
import { SANDBOX_EXEC, sandboxProfile, sandboxReport } from './sandbox.js'
import { useHelperPty } from './testing/helper-binary.js'

const LIVE = process.platform === 'darwin' && existsSync(SANDBOX_EXEC)

describe('ADR-0012 sandbox profile', () => {
  it('never uses the local-ip network rule that lets every connection out', () => {
    for (const network of [false, true]) {
      const profile = sandboxProfile({ network, writable: ['/tmp/work'] })
      expect(profile).not.toMatch(/network\*\s*\(local ip/)
      expect(profile).toContain('(deny lsopen)')
      expect(profile).toContain('(deny appleevent-send)')
    }
  })

  it('closes the network and the DNS socket unless asked, and keeps loopback', () => {
    const offline = sandboxProfile({ network: false, writable: [] })
    expect(offline).toContain('(deny network*)')
    expect(offline).toContain('(deny network-outbound (literal "/private/var/run/mDNSResponder"))')
    expect(offline).toContain('(allow network-outbound (remote ip "localhost:*"))')
    expect(sandboxProfile({ network: true, writable: [] })).not.toContain('(deny network')
  })

  it('confines writes to the given folders and temp, unless the plan lifts the limit', () => {
    const confined = sandboxProfile({ network: false, writable: ['/tmp/work'] })
    expect(confined).toContain('(deny file-write*)')
    expect(confined).toContain('(subpath "/private/tmp")')
    expect(sandboxProfile({ network: false, writable: null })).not.toContain('file-write')
    expect(sandboxReport({ network: false, writable: null }).writable).toBe('unconfined')
  })

  it('refuses a folder that would break out of the profile string', () => {
    expect(() => sandboxProfile({ network: false, writable: ['/tmp/a") (allow network*'] })).toThrow()
    expect(() => sandboxProfile({ network: false, writable: ['/tmp/a\\b'] })).toThrow()
  })
})

describe.skipIf(!LIVE)('ADR-0012 sandboxed dev shell (live macOS)', () => {
  beforeAll(async () => {
    await useHelperPty()
  }, 240_000)

  const dirs: string[] = []
  let server: Server | undefined
  afterEach(() => {
    server?.close()
    server = undefined
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function folder(base: string): string {
    const dir = mkdtempSync(path.join(base, '.omnis-sbx-'))
    dirs.push(dir)
    return dir
  }

  function args(cwd: string, command: string): ShellArgs {
    return { command, cwd, timeout_ms: 8000, background: false, network: false }
  }

  // The commands write outside the root on purpose. That raise is taken as confirmed by a click, so the sandbox,
  // not the policy, decides.
  function call(network: boolean, writable: string[]): ShellCall {
    const grant = testGrant({ tier: 3, method: 'click', triggers: ['path_outside_root'], roots: writable })
    return { dryRun: false, idempotencyKey: createId('shell'), grant, sandbox: { network, writable } }
  }

  function output(after: unknown): string {
    const record = after as { stdout: string; stderr: string }
    return `${record.stdout}\n${record.stderr}`
  }

  it('writes inside the root and is refused outside it', async () => {
    const root = folder(tmpdir())
    // Outside every writable folder: not under temp, so the home folder.
    const outside = folder(homedir())
    const result = await executeShell(
      args(root, `print -r in > ${root}/in.txt; print -r out > ${outside}/out.txt; print -r rc=$?`),
      call(false, [root]),
    )
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(readFileSync(path.join(root, 'in.txt'), 'utf8')).toBe('in\n')
    expect(existsSync(path.join(outside, 'out.txt'))).toBe(false)
    expect(output(result.after)).toMatch(/operation not permitted/i)
    expect(result.after).toMatchObject({ sandbox: { network: false } })
  })

  it('refuses an outside connection at once, cannot resolve names, and still reaches localhost', async () => {
    server = createServer((socket) => socket.end())
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    const root = folder(tmpdir())
    const started = Date.now()
    const result = await executeShell(
      args(
        root,
        // 192.0.2.1 is TEST-NET-1: never routed, so without the sandbox this would hang until the timeout.
        `zmodload zsh/net/tcp; ztcp 192.0.2.1 80; print -r out=$?; ztcp 127.0.0.1 ${port} && print -r local=ok; /sbin/ping -c 1 -t 1 example.com`,
      ),
      call(false, [root]),
    )
    expect(Date.now() - started).toBeLessThan(6000)
    const text = output(result.after)
    expect(text).toMatch(/operation not permitted/i)
    expect(text).toContain('out=1')
    expect(text).toContain('local=ok')
    // The resolver socket is closed, so the name never leaves the machine.
    expect(text).toContain('cannot resolve example.com')
  })

  it('a fixed-command caller (test runner, docker, codex) runs its command confined the same way', async () => {
    const root = folder(tmpdir())
    const outside = folder(homedir())
    // The policy sees only `zsh suite.sh` in the root; what the suite does is up to the sandbox.
    writeFileSync(path.join(root, 'suite.sh'), `print -r in > in.txt\nprint -r out > ${outside}/out.txt\nzmodload zsh/net/tcp\nztcp 192.0.2.1 80; print -r net=$?\n`)
    const shell = args(root, 'zsh -f suite.sh')
    const result = await executeShell(shell, { dryRun: false, idempotencyKey: createId('shell'), grant: toolGrant(shell, [root], 'base'), sandbox: toolSandbox([root]) })
    expect(result.ok).toBe(true)
    expect(existsSync(path.join(root, 'in.txt'))).toBe(true)
    expect(existsSync(path.join(outside, 'out.txt'))).toBe(false)
    expect(output(result.after)).toContain('net=1')
  })

  describe('the tool reads the harness grant (ADR-0011)', () => {
    type Grant = { tier: 0 | 1 | 2 | 3; triggers: Array<'path_outside_root' | 'network_access'>; method: 'notify' | 'click' | 'voice' }
    const run = (root: string, command: string, grant: Grant, extra: Record<string, unknown> = {}, dryRun = false) =>
      shellTool.run(
        { command, cwd: root, timeout_ms: 8000, ...extra },
        {
          dryRun,
          idempotencyKey: createId('shell'),
          signal: undefined,
          grant: { ...grant, roots: [root], org_domains: [], task_id: 't', node_id: 'n' },
        },
      )

    it('an outside-root write under a tier 2 grant is refused with the tier an approval must cover', async () => {
      const root = folder(tmpdir())
      const outside = folder(homedir())
      const result = await run(root, `print -r x > ${outside}/x.txt`, { tier: 2, triggers: [], method: 'notify' })
      expect(result.ok).toBe(false)
      expect(result.error).toMatchObject({ code: 'E_DENIED', required_tier: 3, required_triggers: ['path_outside_root'] })
      expect(existsSync(path.join(outside, 'x.txt'))).toBe(false)
    })

    it('a voice grant never covers tier 3; a click that covers the trigger writes outside the root', async () => {
      const root = folder(tmpdir())
      const outside = folder(homedir())
      const command = `print -r x > ${outside}/x.txt`
      expect((await run(root, command, { tier: 3, triggers: ['path_outside_root'], method: 'voice' })).ok).toBe(false)
      const clicked = await run(root, command, { tier: 3, triggers: ['path_outside_root'], method: 'click' })
      expect(clicked.ok).toBe(true)
      expect(readFileSync(path.join(outside, 'x.txt'), 'utf8')).toBe('x\n')
      expect(clicked.after).toMatchObject({ sandbox: { network: false, writable: 'unconfined' } })
    })

    it('network needs a tier 3 click that covers network_access, and the dry run says what the sandbox allows', async () => {
      const root = folder(tmpdir())
      const refused = await run(root, 'print -r hi', { tier: 2, triggers: [], method: 'notify' }, { network: true })
      expect(refused.error).toMatchObject({ code: 'E_DENIED', required_tier: 3, required_triggers: ['network_access'] })
      const dry = await run(root, 'print -r hi', { tier: 2, triggers: [], method: 'notify' }, {}, true)
      expect(dry.after).toMatchObject({ tier: 2, sandbox: { network: false } })
      const online = await run(root, 'print -r hi', { tier: 3, triggers: ['network_access'], method: 'click' }, { network: true })
      expect(online.ok).toBe(true)
      expect(online.after).toMatchObject({ stdout: expect.stringContaining('hi'), sandbox: { network: true } })
    })
  })
})
