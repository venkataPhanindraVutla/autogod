import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import { ERROR_CODES, RUNGS, TIERS, CapabilitySchema } from '@omnis/capability-spec'
import { createLogger, attachToolServer, type ToolDefinition, type ToolResultBody } from '@omnis/shared'
import { createEchoTool, echoTool } from './echo.js'
import { createFsDeleteTool, fsDeleteTool } from './fs-delete.js'
import { nodeFs, type StubFs } from './fs-io.js'
import { createFsReadTool, fsReadTool } from './fs-read.js'
import { attachEchoServer, attachFsServer } from './servers.js'

/** ADR-0011: a live call carries the harness grant; the stub tools ignore it, the kit insists on it. */
const GRANT = { tier: 3, triggers: [], method: 'click', roots: [], org_domains: [], task_id: 'task-1', node_id: 'node-1' }
const SECRET = 'sk-live-secretvalue'
const BODY = 'fixture-body-9f3a'

interface Rpc {
  result?: {
    tools?: Array<{ name: string }>
    protocolVersion?: string
    structuredContent?: ToolResultBody
    isError?: boolean
  }
  error?: { message: string }
}

function session(
  tools: readonly ToolDefinition[] | ((input: PassThrough, output: PassThrough) => { close(): void }),
) {
  const toServer = new PassThrough()
  const fromServer = new PassThrough()
  const server =
    typeof tools === 'function'
      ? tools(toServer, fromServer)
      : attachToolServer({ tools, input: toServer, output: fromServer, serverName: 'test' })
  let buffer = ''
  const lines: string[] = []
  const waiters: Array<(line: string) => void> = []
  fromServer.setEncoding('utf8')
  fromServer.on('data', (chunk: string) => {
    buffer += chunk
    let newline = buffer.indexOf('\n')
    while (newline !== -1) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else lines.push(line)
      newline = buffer.indexOf('\n')
    }
  })
  let nextId = 1
  async function request(method: string, params?: unknown): Promise<Rpc> {
    const id = nextId
    nextId += 1
    const pending = new Promise<string>((resolve) => {
      const queued = lines.shift()
      if (queued !== undefined) resolve(queued)
      else waiters.push(resolve)
    })
    toServer.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return JSON.parse(await pending) as Rpc
  }
  function notify(method: string): void {
    toServer.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`)
  }
  return { server, request, notify }
}

async function initialize(client: ReturnType<typeof session>): Promise<void> {
  const ready = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'stub-test', version: '0' },
  })
  expect(ready.result?.protocolVersion).toBe('2024-11-05')
  client.notify('notifications/initialized')
}

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'omnis-stub-'))
  dirs.push(dir)
  return dir
}

/** T-025: the folder a call may touch comes from the harness grant, never from the arguments. */
function grantFor(dir: string) {
  return { ...GRANT, roots: [dir] }
}

function guardFs(outsideDir: string): StubFs {
  const outside = path.resolve(outsideDir)
  function watch(target: string): void {
    const resolved = path.resolve(target)
    if (resolved === outside || resolved.startsWith(`${outside}${path.sep}`)) {
      throw new Error('statted or read outside the granted root')
    }
  }
  return {
    async realpath(target) {
      watch(target)
      return nodeFs.realpath(target)
    },
    async lstat(target) {
      watch(target)
      return nodeFs.lstat(target)
    },
    async stat(target) {
      watch(target)
      return nodeFs.stat(target)
    },
    async readFile(target, options) {
      watch(target)
      return nodeFs.readFile(target, options)
    },
  }
}

describe('T-013 stub tools', () => {
  it('contract fields use only contract tiers, rungs, and error codes', () => {
    expect(echoTool.tier).toBe(0)
    expect(echoTool.rungs).toEqual(['T0'])
    expect(echoTool.dry_run).toBe(false)
    expect(fsReadTool.tier).toBe(0)
    expect(fsReadTool.rungs).toEqual(['T0'])
    expect(fsReadTool.dry_run).toBe(false)
    expect(fsDeleteTool.tier).toBe(3)
    expect(fsDeleteTool.rungs).toEqual(['T0'])
    expect(fsDeleteTool.dry_run).toBe(true)
    expect(fsDeleteTool.idempotency_key).toBe('stub.fs.delete:declared')
    for (const tool of [echoTool, fsReadTool, fsDeleteTool]) {
      const parsed = CapabilitySchema.parse({
        id: tool.id,
        tier: tool.tier,
        rungs: [...tool.rungs],
        dry_run: tool.dry_run,
        idempotency_key: tool.idempotency_key,
        tier_escalation: [...tool.tier_escalation],
      })
      expect(TIERS).toContain(parsed.tier)
      for (const rung of parsed.rungs) expect(RUNGS).toContain(rung)
      expect(parsed.tier_escalation).toEqual([])
    }
    expect(ERROR_CODES).toEqual(['E_UNSUPPORTED', 'E_DENIED', 'E_TIMEOUT', 'E_PARTIAL'])
  })

  it('echo is tier 0 and the echo server lists only stub.text.echo', async () => {
    const client = session(attachEchoServer)
    await initialize(client)
    const listed = await client.request('tools/list')
    expect(listed.result?.tools?.map((tool) => tool.name)).toEqual(['stub.text.echo'])
    const called = await client.request('tools/call', {
      name: 'stub.text.echo',
      arguments: { text: 'hello' },
    })
    expect(called.result?.isError).toBe(false)
    expect(called.result?.structuredContent?.ok).toBe(true)
    expect(called.result?.structuredContent?.dry_run).toBe(false)
    expect(called.result?.structuredContent?.after).toEqual({ text: 'hello' })
    expect(called.result?.structuredContent?.undo_handle).toBeNull()
    expect(called.result?.structuredContent?.undo_unavailable_reason).toBe(
      'read-only echo has nothing to undo',
    )
    client.server.close()
  })

  it('echo returns E_UNSUPPORTED for the unsupported sentinel', async () => {
    const client = session([echoTool])
    await initialize(client)
    const called = await client.request('tools/call', {
      name: 'stub.text.echo',
      arguments: { text: 'unsupported' },
    })
    expect(called.result?.isError).toBe(true)
    expect(called.result?.structuredContent?.error).toEqual({
      code: 'E_UNSUPPORTED',
      explanation: 'stub.text.echo cannot echo the sentinel "unsupported"',
    })
    client.server.close()
  })

  it('fs-read is tier 0 and returns text from a temp file', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'note.txt')
    writeFileSync(file, 'hello from temp')
    const client = session(attachFsServer)
    await initialize(client)
    const listed = await client.request('tools/list')
    expect(listed.result?.tools?.map((tool) => tool.name)).toEqual(['stub.fs.read', 'stub.fs.delete'])
    const called = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: file },
      grant: grantFor(dir),
    })
    expect(called.result?.structuredContent?.ok).toBe(true)
    expect(called.result?.structuredContent?.after).toEqual({ text: 'hello from temp' })
    expect(called.result?.structuredContent?.undo_handle).toBeNull()
    client.server.close()
  })

  it('fs-read returns E_UNSUPPORTED when the file is missing and the error omits the body', async () => {
    const dir = tempDir()
    const missing = path.join(dir, 'missing.txt')
    const client = session([fsReadTool])
    await initialize(client)
    const called = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: missing },
      grant: grantFor(dir),
    })
    expect(called.result?.structuredContent?.ok).toBe(false)
    expect(called.result?.structuredContent?.error?.code).toBe('E_UNSUPPORTED')
    expect(called.result?.structuredContent?.error?.explanation).toBe(
      'stub.fs.read cannot read a path that does not exist',
    )
    expect(JSON.stringify(called)).not.toContain(BODY)
    expect(JSON.stringify(called)).not.toContain(SECRET)
    client.server.close()
  })

  it('fs-read returns E_DENIED when permission is refused and the error omits the body', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'locked.txt')
    writeFileSync(file, `${SECRET}\n${BODY}`)
    chmodSync(file, 0)
    const client = session([fsReadTool])
    await initialize(client)
    const called = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: file },
      grant: grantFor(dir),
    })
    chmodSync(file, 0o644)
    expect(called.result?.structuredContent?.error?.code).toBe('E_DENIED')
    expect(called.result?.structuredContent?.error?.explanation).toBe(
      'stub.fs.read was denied permission to read the path',
    )
    expect(JSON.stringify(called)).not.toContain(SECRET)
    expect(JSON.stringify(called)).not.toContain(BODY)
    client.server.close()
  })

  it('fs-delete is tier 3 and a live call returns only a dry run without deleting the fixture', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'keep.txt')
    writeFileSync(file, `${SECRET}\n${BODY}`)
    const client = session([fsDeleteTool])
    await initialize(client)
    const live = await client.request('tools/call', {
      name: 'stub.fs.delete',
      arguments: { path: file },
      dry_run: false,
      idempotency_key: 'live-once',
      grant: grantFor(dir),
    })
    expect(live.result?.structuredContent?.ok).toBe(true)
    expect(live.result?.structuredContent?.dry_run).toBe(true)
    expect(live.result?.structuredContent?.undo_handle).toBeNull()
    expect(live.result?.structuredContent?.undo_unavailable_reason).toContain('never applies a delete')
    expect(live.result?.structuredContent?.before).toEqual({ path: file, exists: true })
    expect(live.result?.structuredContent?.after).toEqual({ path: file, exists: false })
    expect(readFileSync(file, 'utf8')).toBe(`${SECRET}\n${BODY}`)
    expect(JSON.stringify(live)).not.toContain(SECRET)
    expect(JSON.stringify(live)).not.toContain(BODY)
    const replay = await client.request('tools/call', {
      name: 'stub.fs.delete',
      arguments: { path: file },
      dry_run: false,
      idempotency_key: 'live-once',
      grant: grantFor(dir),
    })
    expect(replay.result?.structuredContent?.dry_run).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(`${SECRET}\n${BODY}`)
    client.server.close()
  })

  it('fs-delete returns E_DENIED for a relative path and does not delete', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'keep.txt')
    writeFileSync(file, BODY)
    const client = session([fsDeleteTool])
    await initialize(client)
    const called = await client.request('tools/call', {
      name: 'stub.fs.delete',
      arguments: { path: `sk-live-secretvalue/${BODY}` },
      dry_run: false,
      idempotency_key: 'relative',
      grant: grantFor(dir),
    })
    expect(called.result?.structuredContent?.ok).toBe(false)
    expect(called.result?.structuredContent?.dry_run).toBe(true)
    expect(called.result?.structuredContent?.error?.code).toBe('E_DENIED')
    expect(JSON.stringify(called)).not.toContain(SECRET)
    expect(JSON.stringify(called)).not.toContain(BODY)
    expect(readFileSync(file, 'utf8')).toBe(BODY)
    client.server.close()
  })

  it('errors and logs omit secrets and file bodies', async () => {
    const dir = tempDir()
    const file = path.join(dir, 'secret.txt')
    const binary = path.join(dir, 'binary.txt')
    writeFileSync(file, `${SECRET}\n${BODY}`)
    writeFileSync(binary, Buffer.concat([Buffer.from(SECRET), Buffer.from([0]), Buffer.from(BODY)]))
    const logged: string[] = []
    const logger = createLogger((line) => logged.push(line))
    const client = session([
      createEchoTool({ logger }),
      createFsReadTool({ logger }),
      createFsDeleteTool({ logger }),
    ])
    await initialize(client)
    await client.request('tools/call', {
      name: 'stub.text.echo',
      arguments: { text: `${SECRET} ${BODY}` },
    })
    const binaryRead = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: binary },
      grant: grantFor(dir),
    })
    const folder = path.join(dir, 'folder')
    mkdirSync(folder)
    const directoryRead = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: folder },
      grant: grantFor(dir),
    })
    await client.request('tools/call', {
      name: 'stub.fs.delete',
      arguments: { path: file },
      dry_run: false,
      idempotency_key: 'log-check',
      grant: grantFor(dir),
    })
    expect(binaryRead.result?.structuredContent?.error?.code).toBe('E_UNSUPPORTED')
    expect(directoryRead.result?.structuredContent?.error?.code).toBe('E_UNSUPPORTED')
    const errors = JSON.stringify([binaryRead, directoryRead])
    expect(errors).not.toContain(SECRET)
    expect(errors).not.toContain(BODY)
    const blob = logged.join('\n')
    expect(blob).not.toContain(SECRET)
    expect(blob).not.toContain(BODY)
    expect(blob).not.toContain(file)
    expect(readFileSync(file, 'utf8')).toBe(`${SECRET}\n${BODY}`)
    client.server.close()
  })

  it('an absolute path outside the temp root returns E_DENIED without statting or reading', async () => {
    const root = tempDir()
    const outsideDir = tempDir()
    const outsideFile = path.join(outsideDir, 'secret.txt')
    const outsideBody = 'outside-body-7c2e'
    writeFileSync(outsideFile, outsideBody)
    const client = session([
      createFsReadTool({ fs: guardFs(outsideDir) }),
      createFsDeleteTool({ fs: guardFs(outsideDir) }),
    ])
    await initialize(client)
    const read = await client.request('tools/call', {
      name: 'stub.fs.read',
      arguments: { path: outsideFile },
      grant: grantFor(root),
    })
    const escaped = path.resolve(root, '..', path.basename(outsideDir), 'secret.txt')
    const deleted = await client.request('tools/call', {
      name: 'stub.fs.delete',
      arguments: { path: escaped },
      dry_run: false,
      idempotency_key: 'outside',
      grant: grantFor(root),
    })
    expect(read.result?.structuredContent?.ok).toBe(false)
    expect(read.result?.structuredContent?.error?.code).toBe('E_DENIED')
    expect(read.result?.structuredContent?.before).toBeNull()
    expect(read.result?.structuredContent?.after).toBeNull()
    expect(deleted.result?.structuredContent?.ok).toBe(false)
    expect(deleted.result?.structuredContent?.dry_run).toBe(true)
    expect(deleted.result?.structuredContent?.error?.code).toBe('E_DENIED')
    expect(deleted.result?.structuredContent?.before).toBeNull()
    expect(deleted.result?.structuredContent?.after).toBeNull()
    const payload = JSON.stringify([read, deleted])
    expect(payload).not.toContain(outsideBody)
    expect(readFileSync(outsideFile, 'utf8')).toBe(outsideBody)
    expect(fsDeleteTool.tier).toBe(3)
    client.server.close()
  })

  it('tool source imports only capability-spec, shared, node, or its own folder', () => {
    const dir = import.meta.dirname
    const sources = readdirSync(dir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    expect(sources.length).toBeGreaterThan(0)
    for (const name of sources) {
      const text = readFileSync(path.join(dir, name), 'utf8')
      const specifiers = [...text.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1] ?? '')
      for (const specifier of specifiers) {
        const allowed =
          specifier === '@omnis/capability-spec' ||
          specifier === '@omnis/shared' ||
          specifier.startsWith('@omnis/shared/') ||
          specifier.startsWith('node:') ||
          specifier.startsWith('./')
        expect(allowed, `${name} imports ${specifier}`).toBe(true)
        expect(specifier).not.toContain('@omnis/harness')
      }
    }
  })
})
