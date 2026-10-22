import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnHelper } from './bridge.js'
import { swiftc } from '@omnis/shared/testing/swift'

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
