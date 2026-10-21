import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/**
 * Runs `/usr/bin/swiftc`. SDKROOT from the environment wins; otherwise the newest
 * /Library/Developer/CommandLineTools/SDKs/MacOSX<N>.sdk whose probe compile succeeds is used
 * (some SDK versions cannot build the helper) and the choice is cached. An x64 Node on Apple
 * silicon starts swiftc under Rosetta, where its arm64-only driver cannot load, so it is run
 * through `arch -arm64` there.
 */
let swiftcSetup: { env: NodeJS.ProcessEnv; prefix: string[] } | undefined
function swiftcRun(prefix: string[], env: NodeJS.ProcessEnv, args: string[], cwd?: string): void {
  execFileSync(prefix[0] ?? '/usr/bin/swiftc', [...prefix.slice(1), ...args], { cwd, env, stdio: 'pipe' })
}
export function swiftc(args: string[], cwd?: string): void {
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
            swiftcRun(prefix, trial, ['-parse-as-library', '-o', path.join(probeDir, 'probe'), source])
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
  swiftcRun(swiftcSetup.prefix, swiftcSetup.env, args, cwd)
}

/**
 * Test support. A tool package may not import another tool, so this finds the Swift helper sources by path
 * and uses the same content-hash cache directory the native-os tests use (a binary built by either
 * is reused by both). Compiles with `/usr/bin/swiftc -parse-as-library` when the cache is cold.
 */
export function buildHelperForTest(): string {
  const root = path.resolve(import.meta.dirname, '../../../../native-os/helpers/macos-swift')
  const files = readdirSync(path.join(root, 'Sources'))
    .filter((name) => name.endsWith('.swift'))
    .sort()
    .map((name) => path.join(root, 'Sources', name))
  const hash = createHash('sha256')
  for (const file of files) hash.update(file).update(readFileSync(file))
  const dir = path.join(tmpdir(), `omnis-helper-${hash.digest('hex').slice(0, 16)}`)
  const binary = path.join(dir, 'omnis-macos-helper')
  const ready = path.join(dir, 'ready')
  if (existsSync(ready)) return binary
  mkdirSync(dir, { recursive: true })
  const temp = `${binary}.${process.pid}`
  swiftc(['-parse-as-library', '-o', temp, ...files], root)
  renameSync(temp, binary)
  writeFileSync(ready, '')
  return binary
}

/** Points the shell executor at the compiled helper for the rest of this test file's process. */
export function useHelperPty(): string {
  const binary = buildHelperForTest()
  process.env.OMNIS_MACOS_HELPER = binary
  return binary
}
