import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeClock, fakeSource } from './fakes.js'
import { chmodSync, mkdirSync } from 'node:fs'
import { DEFAULT_INPUT_LOCK_PATH, createInputLock, unsafeLockDirReason } from './lock.js'
import { runtimeDirPath } from '@omnis/shared/platform'

let dir: string
let lockPath: string
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'omnis-lock-'))
  lockPath = path.join(dir, 'input.lock')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('T-230 input lock', () => {
  it('holds the watchdog lock file and refuses a second owner', async () => {
    const input = fakeSource()
    const lock = createInputLock({ lockPath, source: input.source, clock: fakeClock().clock })
    const first = await lock.acquire()
    expect(first.ok).toBe(true)
    expect(readFileSync(lockPath, 'utf8')).toBe('held\n')
    expect(await lock.acquire()).toEqual({ ok: false, reason: 'held' })
    if (first.ok) first.lease.release()
    expect(existsSync(lockPath)).toBe(false)
    expect((await lock.acquire()).ok).toBe(true)
  })

  it('refuses a lock the watchdog or another process already holds', async () => {
    writeFileSync(lockPath, 'held\n')
    const lock = createInputLock({ lockPath, source: fakeSource().source, clock: fakeClock().clock })
    expect(await lock.acquire()).toEqual({ ok: false, reason: 'held' })
    expect(existsSync(lockPath)).toBe(true)
  })

  it('Physical input yields control within 200ms', async () => {
    const input = fakeSource()
    const time = fakeClock()
    const lock = createInputLock({ lockPath, source: input.source, clock: time.clock })
    const got = await lock.acquire()
    if (!got.ok) throw new Error('lock not acquired')
    const { lease } = got
    await time.advance(130)
    expect(lease.state).toBe('held')
    input.touch()
    const touchedAt = time.clock.now()
    await time.advance(200)
    expect(lease.state).toBe('yielded')
    expect(lease.yieldReason).toBe('physical_input')
    expect(lease.yieldedAt).not.toBeNull()
    expect((lease.yieldedAt as number) - touchedAt).toBeLessThanOrEqual(200)
    expect(lease.signal.aborted).toBe(true)
    expect(existsSync(lockPath)).toBe(false)
    expect(await lease.check()).toBe(false)
  })

  it('an action-time check yields immediately, without waiting for a poll', async () => {
    const input = fakeSource()
    const time = fakeClock()
    const got = await createInputLock({ lockPath, source: input.source, clock: time.clock }).acquire()
    if (!got.ok) throw new Error('lock not acquired')
    input.touch()
    expect(await got.lease.check()).toBe(false)
    expect(got.lease.yieldedAt).toBe(0)
  })

  it('keeps the lock while no physical input arrives', async () => {
    const time = fakeClock()
    const got = await createInputLock({ lockPath, source: fakeSource().source, clock: time.clock }).acquire()
    if (!got.ok) throw new Error('lock not acquired')
    await time.advance(5_000)
    expect(got.lease.state).toBe('held')
    expect(existsSync(lockPath)).toBe(true)
  })

  it('yields when the watchdog kill switch removes the lock file, and does not recreate it', async () => {
    const time = fakeClock()
    const got = await createInputLock({ lockPath, source: fakeSource().source, clock: time.clock }).acquire()
    if (!got.ok) throw new Error('lock not acquired')
    rmSync(lockPath)
    await time.advance(50)
    expect(got.lease.state).toBe('yielded')
    expect(got.lease.yieldReason).toBe('lock_removed')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('failure path: an unreadable input counter yields rather than assuming the user is away', async () => {
    const input = fakeSource()
    const time = fakeClock()
    const got = await createInputLock({ lockPath, source: input.source, clock: time.clock }).acquire()
    if (!got.ok) throw new Error('lock not acquired')
    input.break()
    await time.advance(50)
    expect(got.lease.yieldReason).toBe('input_source_unavailable')
    expect(existsSync(lockPath)).toBe(false)
  })

  it('rejects a poll period that cannot meet the budget', () => {
    expect(() => createInputLock({ lockPath, source: fakeSource().source, pollMs: 150 })).toThrow(RangeError)
  })

  it('the default lock path is per-user and under the managed omnis directory', () => {
    expect(DEFAULT_INPUT_LOCK_PATH).toBe(path.join(runtimeDirPath(), 'input.lock'))
  })

  it('failure path: refuses a lock directory that group or others can write', () => {
    const shared = path.join(dir, 'shared')
    mkdirSync(shared, { mode: 0o700 })
    expect(unsafeLockDirReason(shared)).toBeNull()
    chmodSync(shared, 0o770)
    expect(unsafeLockDirReason(shared)).toMatch(/writable by group or others/)
    chmodSync(shared, 0o702)
    expect(unsafeLockDirReason(shared)).toMatch(/writable by group or others/)
  })

  it('failure path: refuses a missing or non-directory lock directory', () => {
    expect(unsafeLockDirReason(path.join(dir, 'nope'))).toMatch(/could not be inspected/)
    writeFileSync(path.join(dir, 'file'), '')
    expect(unsafeLockDirReason(path.join(dir, 'file'))).toMatch(/not a directory/)
  })

  it('failure path: acquire is E_DENIED-bound (unsafe_dir) when the directory is not owner-only, and creates no lock', async () => {
    const shared = path.join(dir, 'open')
    mkdirSync(shared, { mode: 0o700 })
    chmodSync(shared, 0o777)
    const file = path.join(shared, 'input.lock')
    const lock = createInputLock({ lockPath: file, enforceOwnerOnlyDir: true, source: fakeSource().source, clock: fakeClock().clock })
    const got = await lock.acquire()
    expect(got).toMatchObject({ ok: false, reason: 'unsafe_dir' })
    expect(existsSync(file)).toBe(false)
  })
})
