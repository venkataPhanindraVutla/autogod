import { afterEach, describe, expect, it, vi } from 'vitest'
import { BridgeError } from './bridge'
import { retryWhileStarting } from './tauriBridge'

afterEach(() => vi.useRealTimers())

describe('T-030 bridge startup wait', () => {
  it('retries E_DAEMON_UNAVAILABLE until the daemon answers', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const result = retryWhileStarting(async () => {
      attempts += 1
      if (attempts < 3) throw new BridgeError('E_DAEMON_UNAVAILABLE', 'the daemon is not reachable')
      return 'ok'
    })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(result).resolves.toBe('ok')
    expect(attempts).toBe(3)
  })

  it('does not retry any other code', async () => {
    let attempts = 0
    await expect(
      retryWhileStarting(async () => {
        attempts += 1
        throw new BridgeError('E_POLICY', 'refused')
      }),
    ).rejects.toMatchObject({ code: 'E_POLICY' })
    expect(attempts).toBe(1)
  })

  it('gives up after the deadline and throws the last error', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const result = retryWhileStarting(async () => {
      attempts += 1
      throw new BridgeError('E_DAEMON_UNAVAILABLE', 'the daemon is not reachable')
    })
    const settled = expect(result).rejects.toMatchObject({ code: 'E_DAEMON_UNAVAILABLE' })
    await vi.advanceTimersByTimeAsync(31_000)
    await settled
    expect(attempts).toBeGreaterThan(10)
    expect(attempts).toBeLessThanOrEqual(62)
  })
})
