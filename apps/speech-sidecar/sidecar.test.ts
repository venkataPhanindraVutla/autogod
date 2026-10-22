import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

/**
 * Runs the sidecar's pytest suite under uv with an aarch64 interpreter, so `pnpm test` covers it.
 * `arch -arm64` keeps a Rosetta Node from handing uv an x86_64 preference. pytest is the only
 * package uv may fetch; no model library and no weights are involved.
 */
// `arch -arm64` and ~/.local/bin/uv are macOS-only; the Linux suite runs pytest itself when the sidecar gets a CI job (T-420).
it.skipIf(process.platform !== 'darwin')('pytest passes (fake engines, no models, no network use beyond the dev dependency)', async () => {
  const env = { ...process.env }
  delete env.VIRTUAL_ENV
  const uv = path.join(homedir(), '.local/bin/uv')
  try {
    const { stdout } = await run('/usr/bin/arch', ['-arm64', uv, 'run', '--python', '3.13', '--project', '.', 'pytest', '-q'], {
      cwd: import.meta.dirname,
      env,
      timeout: 170_000,
    })
    expect(stdout).toMatch(/\d+ passed/)
    expect(stdout).not.toMatch(/failed|error/i)
  } catch (error) {
    throw new Error(`pytest failed:\n${(error as { stdout?: string }).stdout ?? ''}\n${(error as { stderr?: string }).stderr ?? ''}`)
  }
}, 180_000)
