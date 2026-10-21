import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { GuiHelper } from '../helper.js'
import { fakeClock, fakeSource } from '../input-lock/fakes.js'
import { createInputLock } from '../input-lock/index.js'
import { visionCapabilities } from './capabilities.js'
import { createVisionTools } from './tools.js'

function reply(after: unknown, dryRun = false) {
  return { ok: true, dry_run: dryRun, before: null, after, undo_handle: null, undo_unavailable_reason: 'fake' }
}

let dir: string
let lockPath: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-vision-'))
  lockPath = path.join(dir, 'input.lock')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function setup(onCall?: (method: string, params: Record<string, string>) => void) {
  const input = fakeSource()
  const time = fakeClock()
  const calls: Array<{ method: string; params: Record<string, string>; dry_run?: boolean; lockHeld: boolean }> = []
  const helper: GuiHelper = {
    async call(request) {
      const params = request.params ?? {}
      calls.push({ method: request.method, params, dry_run: request.dry_run, lockHeld: existsSync(lockPath) })
      onCall?.(request.method, params)
      if (request.method === 'gui.vision.screenshot') {
        writeFileSync(params.path as string, 'png')
        return reply({ path: params.path, width: 100, height: 80 }, request.dry_run)
      }
      return reply({ done: true }, request.dry_run)
    },
  }
  const lock = createInputLock({ lockPath, source: input.source, clock: time.clock })
  const tools = createVisionTools({ helper, lock, screenshotDir: dir, keepScreenshots: 2 })
  const get = (id: string) => tools.find((t) => t.capability.id === id)!
  return { input, time, calls, lock, tools, get }
}
const ctx = (dryRun = false, key?: string) => ({ dryRun, idempotencyKey: key, signal: undefined })

describe('T-230 vision rung (T5)', () => {
  it('capabilities are T5 only; mutations declare dry_run and an idempotency key', () => {
    for (const capability of visionCapabilities) {
      expect(capability.rungs).toEqual(['T5'])
      if (capability.tier >= 1) {
        expect(capability.dry_run).toBe(true)
        expect(capability.idempotency_key).toBeTruthy()
      }
    }
  })

  it('screenshot returns a path reference, never image data, and rotates old captures', async () => {
    const s = setup()
    const paths: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const result = await s.get('gui.vision.screenshot').run({}, ctx())
      expect(result.ok).toBe(true)
      const after = result.after as { path: string; ref: string }
      expect(after.ref).toMatch(/^shot:/)
      expect(JSON.stringify(result).length).toBeLessThan(500)
      paths.push(after.path)
    }
    expect(existsSync(paths[0] as string)).toBe(false)
    expect(existsSync(paths[2] as string)).toBe(true)
    expect(s.calls.every((c) => !c.lockHeld)).toBe(true)
  })

  it('click runs under the input lock and releases it afterwards', async () => {
    const s = setup()
    const result = await s.get('gui.vision.click').run({ x: 10, y: 20 }, ctx())
    expect(result.ok).toBe(true)
    expect(s.calls[0]).toMatchObject({ method: 'gui.vision.click', params: { x: '10', y: '20' }, lockHeld: true })
    expect(existsSync(lockPath)).toBe(false)
  })

  it('dry run never takes the lock or moves anything', async () => {
    const s = setup()
    const result = await s.get('gui.vision.click').run({ x: 1, y: 1 }, ctx(true))
    expect(result.ok).toBe(true)
    expect(s.calls[0]).toMatchObject({ dry_run: true, lockHeld: false })
  })

  it('failure path: another owner holds the lock, so nothing is sent', async () => {
    const s = setup()
    writeFileSync(lockPath, 'held\n')
    const result = await s.get('gui.vision.key').run({ chord: 'cmd+s' }, ctx())
    expect(result.error?.code).toBe('E_DENIED')
    expect(s.calls).toHaveLength(0)
    expect(existsSync(lockPath)).toBe(true)
  })

  it('Physical input yields control within 200ms: a long type stops at the next chunk and frees the lock', async () => {
    let typed = 0
    const s = setup((method) => {
      if (method !== 'gui.vision.type') return
      typed += 1
      if (typed === 2) s.input.touch()
    })
    const result = await s.get('gui.vision.type').run({ text: 'x'.repeat(200) }, ctx())
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe('E_DENIED')
    expect(result.after).toEqual({ yielded: true, reason: 'physical_input' })
    expect(typed).toBe(2)
    expect(existsSync(lockPath)).toBe(false)
  })

  it('type reports a character count and never the text', async () => {
    const s = setup()
    const result = await s.get('gui.vision.type').run({ text: 'correct horse battery' }, ctx())
    expect(result.ok).toBe(true)
    expect(result.after).toEqual({ characters: 21, typed: true })
    expect(JSON.stringify(result)).not.toContain('horse')
  })

  it('failure path: invalid arguments are rejected before the lock', async () => {
    const s = setup()
    const result = await s.get('gui.vision.click').run({ x: -1, y: 2 }, ctx())
    expect(result.error?.code).toBe('E_UNSUPPORTED')
    expect(s.calls).toHaveLength(0)
  })
})
