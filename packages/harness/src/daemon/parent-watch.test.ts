import { afterEach, describe, expect, it, vi } from 'vitest'
import { parsePid, pidAlive, watchParent } from './parent-watch.js'

afterEach(() => vi.useRealTimers())

describe('T-030 parent watch', () => {
  it('triggers shutdown once when the parent pid disappears', () => {
    vi.useFakeTimers()
    let alive = true
    const onGone = vi.fn()
    watchParent({ parentPid: 4242, onGone, isAlive: () => alive, ppid: () => 4242, platform: 'darwin' })
    vi.advanceTimersByTime(3000)
    expect(onGone).not.toHaveBeenCalled()
    alive = false
    vi.advanceTimersByTime(1000)
    expect(onGone).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(5000)
    expect(onGone).toHaveBeenCalledTimes(1)
  })

  it('treats re-parenting to init as gone on Unix, but not on Windows', () => {
    vi.useFakeTimers()
    const unix = vi.fn()
    const win = vi.fn()
    watchParent({ parentPid: 4242, onGone: unix, isAlive: () => true, ppid: () => 1, platform: 'linux' })
    watchParent({ parentPid: 4242, onGone: win, isAlive: () => true, ppid: () => 1, platform: 'win32' })
    vi.advanceTimersByTime(1000)
    expect(unix).toHaveBeenCalledTimes(1)
    expect(win).not.toHaveBeenCalled()
  })

  it('the stop function cancels the check', () => {
    vi.useFakeTimers()
    const onGone = vi.fn()
    const stop = watchParent({ parentPid: 4242, onGone, isAlive: () => false, platform: 'darwin' })
    stop()
    vi.advanceTimersByTime(5000)
    expect(onGone).not.toHaveBeenCalled()
  })

  it('reads the pid and checks a live one', () => {
    expect(parsePid(undefined)).toBeUndefined()
    expect(parsePid('abc')).toBeUndefined()
    expect(parsePid('1')).toBeUndefined()
    expect(parsePid('4242')).toBe(4242)
    expect(pidAlive(process.pid)).toBe(true)
  })
})
