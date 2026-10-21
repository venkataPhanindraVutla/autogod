import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnHelper } from './bridge.js'

/**
 * Test support: compiles the real helper (every file in Sources/, hooks included) once per source
 * state and shares the binary across test files and vitest workers. The cache directory is keyed
 * by a hash of the sources; a lock directory stops two workers from compiling at once.
 */
export const helperRoot = path.resolve(import.meta.dirname, '../../helpers/macos-swift')
export const helperSourceFiles = (): string[] =>
  readdirSync(path.join(helperRoot, 'Sources'))
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => path.join(helperRoot, 'Sources', name))

/**
 * Runs `/usr/bin/swiftc`. SDKROOT from the environment wins; otherwise the newest
 * /Library/Developer/CommandLineTools/SDKs/MacOSX<N>.sdk whose probe compile succeeds is used
 * (some SDK versions cannot build the helper) and the choice is cached. An x64 Node on Apple
 * silicon starts swiftc under Rosetta, where its arm64-only driver cannot load, so it is run
 * through `arch -arm64` there.
 */
let swiftcSetup: { env: NodeJS.ProcessEnv; prefix: string[] } | undefined
// Async on purpose: a synchronous compile blocks the worker's event loop, and a compile that
// outlasts vitest's 60 s worker RPC timeout shows up as "Timeout calling onTaskUpdate".
const execFileAsync = promisify(execFile)
async function swiftcRun(prefix: string[], env: NodeJS.ProcessEnv, args: string[], cwd?: string): Promise<void> {
  await execFileAsync(prefix[0] ?? '/usr/bin/swiftc', [...prefix.slice(1), ...args], { cwd, env })
}
export async function swiftc(args: string[], cwd?: string): Promise<void> {
  if (!swiftcSetup) {
    let prefix = ['/usr/bin/swiftc']
    if (process.arch === 'x64') {
      try {
        execFileSync('/usr/bin/arch', ['-arm64', '/usr/bin/true'], { stdio: 'pipe' })
        prefix = ['/usr/bin/arch', '-arm64', '/usr/bin/swiftc']
      } catch {
        // an Intel Mac: run swiftc directly
      }
    }
    let env: NodeJS.ProcessEnv = { ...process.env }
    if (!process.env.SDKROOT) {
      const sdks = '/Library/Developer/CommandLineTools/SDKs'
      const version = (name: string): number[] => name.replace(/^MacOSX|\.sdk$/g, '').split('.').map(Number)
      const candidates = (existsSync(sdks) ? readdirSync(sdks) : [])
        .filter((name) => /^MacOSX\d+(?:\.\d+)*\.sdk$/.test(name))
        .sort((a, b) => {
          const [x, y] = [version(a), version(b)]
          for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0)
          return 0
        })
      const probeDir = mkdtempSync(path.join(tmpdir(), 'omnis-sdk-probe-'))
      try {
        const source = path.join(probeDir, 'probe.swift')
        writeFileSync(source, 'import Darwin\n@main struct Probe { static func main() { _ = getpid() } }\n')
        for (const name of candidates) {
          const trial = { ...process.env, SDKROOT: path.join(sdks, name) }
          try {
            await swiftcRun(prefix, trial, ['-parse-as-library', '-o', path.join(probeDir, 'probe'), source])
            env = trial
            break
          } catch {
            // try the next SDK
          }
        }
      } finally {
        rmSync(probeDir, { recursive: true, force: true })
      }
    }
    swiftcSetup = { env, prefix }
  }
  await swiftcRun(swiftcSetup.prefix, swiftcSetup.env, args, cwd)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export async function buildHelperBinary(): Promise<string> {
  const files = helperSourceFiles()
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update(readFileSync(file))
  const dir = path.join(tmpdir(), `omnis-helper-${hash.digest('hex').slice(0, 16)}`)
  const binary = path.join(dir, 'omnis-macos-helper')
  const ready = path.join(dir, 'ready')
  if (existsSync(ready)) return binary
  mkdirSync(dir, { recursive: true })
  const lock = path.join(dir, 'lock')
  const deadline = Date.now() + 200_000
  for (;;) {
    if (existsSync(ready)) return binary
    try {
      mkdirSync(lock)
      break
    } catch {
      // A lock older than four minutes belongs to a dead compile.
      try {
        if (Date.now() - statSync(lock).mtimeMs > 240_000) rmSync(lock, { recursive: true, force: true })
      } catch {
        // lock vanished; retry
      }
      if (Date.now() > deadline) throw new Error('timed out waiting for the helper build')
      await sleep(500)
    }
  }
  try {
    if (!existsSync(ready)) {
      const temp = `${binary}.${process.pid}`
      await swiftc(['-parse-as-library', '-o', temp, ...files], helperRoot)
      renameSync(temp, binary)
      // The first exec of a freshly linked binary is slow; pay it here with a generous deadline.
      const warm = spawnHelper({ binary, timeoutMs: 60_000 })
      try {
        await warm.call({ id: 'warm', method: 'warm.noop' })
      } finally {
        warm.close()
      }
      execFileSync('/usr/bin/touch', [ready])
    }
  } finally {
    rmSync(lock, { recursive: true, force: true })
  }
  return binary
}
