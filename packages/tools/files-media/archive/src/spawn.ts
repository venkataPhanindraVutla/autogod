import { spawn } from 'node:child_process'
import path from 'node:path'
import { OmnisError } from '../../../../shared/src/index.js'
import type { ErrorCode } from '../../../../capability-spec/src/index.js'
import type { PublicPlan } from './plan.js'

const MAX_STDOUT = 1_000_000

export interface CommandRequest {
  command: string
  args: string[]
  /** Passed only to the child. Never returned and never logged. */
  secret?: string
  signal: AbortSignal | undefined
}

export interface CommandResult {
  status: number | null
  stdout: string
}

export interface CommandRunner {
  run(request: CommandRequest): Promise<CommandResult>
}

export type ApplyResult =
  | { ok: true; written: string[] }
  | { ok: false; code: ErrorCode; explanation: string; written: string[] }

export type ListResult = { ok: true; members: string[] } | { ok: false; code: ErrorCode; explanation: string }

export interface ArchiveAdapter {
  list(plan: PublicPlan, secret: string | undefined, signal: AbortSignal | undefined): Promise<ListResult>
  apply(plan: PublicPlan, secret: string | undefined, signal: AbortSignal | undefined): Promise<ApplyResult>
}

/**
 * The logged argv is the public plan. 7zz only accepts a passphrase as an
 * argument, so the child copy gains one extra element that is never returned.
 */
export function withSecret(args: string[], secret: string | undefined): string[] {
  if (!secret) return args
  return [...args, `-p${secret}`]
}

export function parseBsdtarList(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
}

/**
 * 7zz -slt prints the archive itself as the first Path line, then one Path
 * per member. The split is the format's, not something we infer from names.
 */
export function parse7zzMembers(stdout: string, archive: string): string[] {
  const paths: string[] = []
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith('Path = ')) continue
    paths.push(line.slice('Path = '.length))
  }
  if (paths.length === 0) return []
  const first = paths[0] ?? ''
  const archiveName = path.basename(archive)
  if (first === archive || first === archiveName || path.basename(first) === archiveName) {
    return paths.slice(1)
  }
  return paths
}

export function createSpawnArchiveAdapter(runner: CommandRunner = { run: spawnCommand }): ArchiveAdapter {
  return {
    async list(plan, secret, signal) {
      try {
        const result = await runner.run({ command: plan.command, args: plan.argv, secret, signal })
        if (signal?.aborted || result.status === null) {
          return { ok: false, code: 'E_TIMEOUT', explanation: `${plan.command} timed out` }
        }
        if (result.status !== 0) {
          return { ok: false, code: 'E_UNSUPPORTED', explanation: `${plan.command} exited with status ${result.status}` }
        }
        const stdout = stripSecret(result.stdout, secret)
        const members = plan.engine === '7zz' ? parse7zzMembers(stdout, plan.outputs[0] ?? '') : parseBsdtarList(stdout)
        return { ok: true, members }
      } catch (error) {
        return failure(error, plan.command)
      }
    },
    async apply(plan, secret, signal) {
      try {
        const result = await runner.run({ command: plan.command, args: plan.argv, secret, signal })
        if (signal?.aborted || result.status === null) {
          return { ok: false, code: 'E_TIMEOUT', explanation: `${plan.command} timed out`, written: [] }
        }
        if (result.status !== 0) {
          return {
            ok: false,
            code: 'E_UNSUPPORTED',
            explanation: `${plan.command} exited with status ${result.status}`,
            written: [],
          }
        }
        return { ok: true, written: plan.outputs }
      } catch (error) {
        const failed = failure(error, plan.command)
        return { ...failed, written: [] }
      }
    },
  }
}

export function spawnCommand(request: CommandRequest): Promise<CommandResult> {
  const args = request.secret ? withSecret(request.args, request.secret) : request.args
  return new Promise((resolve, reject) => {
    const child = spawn(request.command, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
      signal: request.signal,
      windowsHide: true,
    })
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    const succeed = (result: CommandResult) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_STDOUT) {
        child.kill()
        fail(new OmnisError('E_UNSUPPORTED', `${request.command} listing exceeded the read limit`))
        return
      }
      chunks.push(chunk)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        fail(new OmnisError('E_UNSUPPORTED', `${request.command} is not installed`))
        return
      }
      if (error.name === 'AbortError') {
        fail(new OmnisError('E_TIMEOUT', `${request.command} timed out`))
        return
      }
      fail(new OmnisError('E_UNSUPPORTED', `${request.command} could not be started`))
    })
    child.on('close', (status) => {
      succeed({ status, stdout: Buffer.concat(chunks).toString('utf8') })
    })
  })
}

function failure(error: unknown, command: string): { ok: false; code: ErrorCode; explanation: string } {
  if (error instanceof OmnisError && isCode(error.code)) {
    return { ok: false, code: error.code, explanation: error.message }
  }
  return { ok: false, code: 'E_UNSUPPORTED', explanation: `${command} could not be started` }
}

function isCode(code: string): code is ErrorCode {
  return code === 'E_UNSUPPORTED' || code === 'E_DENIED' || code === 'E_TIMEOUT' || code === 'E_PARTIAL'
}

function stripSecret(stdout: string, secret: string | undefined): string {
  if (!secret || secret.length < 8) return stdout
  return stdout.split(secret).join('')
}
