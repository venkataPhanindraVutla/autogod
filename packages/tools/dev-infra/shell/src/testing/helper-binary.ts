import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { swiftc } from '@omnis/shared/testing/swift'

/**
 * Test support. A tool package may not import another tool, so this finds the Swift helper sources by path
 * and uses the same content-hash cache directory the native-os tests use (a binary built by either
 * is reused by both). Compiles with `/usr/bin/swiftc -parse-as-library` when the cache is cold.
 */
export async function buildHelperForTest(): Promise<string> {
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
  await swiftc(['-parse-as-library', '-o', temp, ...files], root)
  renameSync(temp, binary)
  writeFileSync(ready, '')
  return binary
}

/** Points the shell executor at the compiled helper for the rest of this test file's process. */
export async function useHelperPty(): Promise<string> {
  const binary = await buildHelperForTest()
  process.env.OMNIS_MACOS_HELPER = binary
  return binary
}
