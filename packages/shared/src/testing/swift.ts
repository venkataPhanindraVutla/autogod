import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Test support shared by every package that compiles the Swift helper. */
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
