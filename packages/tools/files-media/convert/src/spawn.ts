import { spawn } from 'node:child_process'
import { rename, stat } from 'node:fs/promises'
import { OmnisError } from '../../../../shared/src/index.js'
import type { DocPlan } from './fidelity.js'

export interface CommandRequest {
  command: string
  args: string[]
  signal: AbortSignal | undefined
  /** Collect stdout (ffprobe JSON). Off by default so output is never buffered or logged. */
  capture?: boolean
}

export interface CommandRunner {
  run(request: CommandRequest): Promise<{ status: number | null; stdout?: string }>
}

export interface DocAdapter {
  run(plan: DocPlan, signal: AbortSignal | undefined): Promise<void>
}

export interface ImageAdapter {
  available(engine: 'vips' | 'magick', signal: AbortSignal | undefined): Promise<boolean>
  run(engine: 'vips' | 'magick', argv: string[], signal: AbortSignal | undefined): Promise<void>
}

export interface AvAdapter {
  run(argv: string[], signal: AbortSignal | undefined): Promise<void>
  /** Runs ffprobe with the argv and returns its JSON stdout. */
  probe(argv: string[], signal: AbortSignal | undefined): Promise<string>
}

export function spawnCommand(request: CommandRequest): Promise<{ status: number | null; stdout?: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(request.command, request.args, {
      shell: false,
      stdio: ['ignore', request.capture ? 'pipe' : 'ignore', 'ignore'],
      signal: request.signal,
      windowsHide: true,
    })
    let settled = false
    const fail = (error: Error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    let stdout = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 1_000_000) stdout += chunk
    })
    const succeed = (status: number | null) => {
      if (settled) return
      settled = true
      resolve(request.capture ? { status, stdout } : { status })
    }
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
    child.on('close', (status) => succeed(status))
  })
}

async function runCommand(runner: CommandRunner, command: string, args: string[], signal: AbortSignal | undefined): Promise<void> {
  const result = await runner.run({ command, args, signal })
  if (signal?.aborted || result.status === null) throw new OmnisError('E_TIMEOUT', `${command} timed out`)
  if (result.status !== 0) throw new OmnisError('E_UNSUPPORTED', `${command} exited with status ${result.status}`)
}

export function createSpawnDocAdapter(runner: CommandRunner = { run: spawnCommand }): DocAdapter {
  return {
    async run(plan, signal) {
      await runCommand(runner, plan.command, plan.argv, signal)
      if (plan.produced !== plan.output) {
        try {
          await stat(plan.produced)
        } catch {
          throw new OmnisError('E_UNSUPPORTED', 'the converter did not create the output')
        }
        await rename(plan.produced, plan.output)
      }
    },
  }
}

export function createSpawnImageAdapter(runner: CommandRunner = { run: spawnCommand }): ImageAdapter {
  return {
    async available(engine, signal) {
      const command = engine === 'vips' ? 'vips' : 'magick'
      const args = engine === 'vips' ? ['-v'] : ['-version']
      try {
        const result = await runner.run({ command, args, signal })
        return result.status === 0
      } catch (error) {
        if (error instanceof OmnisError && error.code === 'E_UNSUPPORTED') return false
        throw error
      }
    },
    async run(engine, argv, signal) {
      await runCommand(runner, engine === 'vips' ? 'vips' : 'magick', argv, signal)
    },
  }
}

export function createSpawnAvAdapter(runner: CommandRunner = { run: spawnCommand }): AvAdapter {
  return {
    run(argv, signal) {
      return runCommand(runner, 'ffmpeg', argv, signal)
    },
    async probe(argv, signal) {
      const result = await runner.run({ command: 'ffprobe', args: argv, signal, capture: true })
      if (signal?.aborted || result.status === null) throw new OmnisError('E_TIMEOUT', 'ffprobe timed out')
      if (result.status !== 0) throw new OmnisError('E_UNSUPPORTED', `ffprobe exited with status ${result.status}`)
      return result.stdout ?? ''
    },
  }
}
