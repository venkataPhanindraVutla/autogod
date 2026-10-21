import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawnHelper, type HelperSession } from './bridge.js'

const helperRoot = path.resolve(import.meta.dirname, '../../helpers/macos-swift')
const sources = ['JSON.swift', 'Permissions.swift', 'Bridge.swift', 'Main.swift'].map((name) =>
  path.join(helperRoot, 'Sources', name),
)

const states = {
  accessibility: 'granted',
  screen_recording: 'denied',
  microphone: 'not_determined',
  automation: 'restricted',
}

let work: string
let binary: string

beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'omnis-t100-'))
  binary = path.join(work, 'omnis-macos-helper')
  execFileSync('/usr/bin/swiftc', ['-parse-as-library', '-o', binary, ...sources], {
    cwd: helperRoot,
    stdio: 'pipe',
  })
  // Compiling is not the only cold cost: the first exec of a freshly linked
  // binary also pays for the OS scanning it and loading the Swift runtime, which
  // under load measured up to 3.2s of the helper's 5s response timeout in the first test.
  // Pay it here, with a generous deadline, so no test body does.
  const warm = path.join(work, 'warm.json')
  writeFileSync(warm, JSON.stringify(states))
  const session = spawnHelper({ binary, cwd: work, fixturePath: warm, timeoutMs: 60_000 })
  try {
    const result = await session.call({ id: 'warm', method: 'permissions.probe' })
    if (!result.ok) throw new Error(`helper warm-up failed: ${JSON.stringify(result.error)}`)
  } finally {
    session.close()
  }
}, 180_000)

afterAll(() => {
  if (work) rmSync(work, { recursive: true, force: true })
})

function fixtureFile(name: string): string {
  const file = path.join(work, name)
  writeFileSync(file, JSON.stringify(states))
  return file
}

async function withSession(fixture: string, body: (session: HelperSession) => Promise<void>): Promise<void> {
  const session = spawnHelper({ binary, cwd: work, fixturePath: fixture })
  try {
    await body(session)
  } finally {
    session.close()
  }
}

describe('T-100 macOS helper bridge', () => {
  it('Probe reports each permission state', async () => {
    await withSession(fixtureFile('probe.json'), async (session) => {
      const result = await session.call({ id: 'probe', method: 'permissions.probe' })
      expect(result.ok).toBe(true)
      expect(result.error).toBeUndefined()
      expect(result.after).toEqual(states)
      expect(result.undo_handle).toBeNull()
      expect(result.undo_unavailable_reason).toBe('a permission probe changes nothing')
    })
  })

  it('bridge round-trip test passes', async () => {
    await withSession(fixtureFile('round.json'), async (session) => {
      const probe = await session.call({ id: 'round-1', method: 'permissions.probe', dry_run: true })
      const allow = await session.call({
        id: 'round-2',
        method: 'permissions.require',
        params: { permission: 'accessibility' },
      })
      expect(probe.dry_run).toBe(true)
      expect(probe.after).toEqual(states)
      expect(allow.ok).toBe(true)
      expect(allow.after).toEqual({ permission: 'accessibility', state: 'granted' })
    })
  })

  it('a denied permission returns a typed error', async () => {
    await withSession(fixtureFile('denied.json'), async (session) => {
      const result = await session.call({
        id: 'deny',
        method: 'permissions.require',
        params: { permission: 'screen_recording', note: 'sk-shouldnotleak' },
      })
      expect(result.ok).toBe(false)
      expect(result.error).toEqual({
        code: 'E_DENIED',
        explanation: 'Screen Recording is denied',
      })
      expect(result.before).toEqual({ permission: 'screen_recording', state: 'denied' })
      expect(result.after).toBeNull()
      expect(JSON.stringify(result)).not.toContain('sk-shouldnotleak')
    })
  })

  it('a stalled helper returns E_TIMEOUT and drops stderr', async () => {
    const script = path.join(work, 'stall.sh')
    writeFileSync(script, '#!/bin/sh\necho sk-shouldnotleak >&2\nsleep 30\n')
    chmodSync(script, 0o755)
    const session = spawnHelper({ binary: script, cwd: work, timeoutMs: 200 })
    try {
      const result = await session.call({ id: 'stall', method: 'permissions.probe' })
      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('E_TIMEOUT')
      expect(JSON.stringify(result)).not.toContain('sk-shouldnotleak')
    } finally {
      session.close()
    }
  })
})
